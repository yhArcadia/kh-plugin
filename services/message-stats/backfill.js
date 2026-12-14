/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 20:40:36
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-15 00:24:03
 * @FilePath: /kh-plugin/services/message-stats/backfill.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { setTimeout as wait } from 'node:timers/promises';
import { canRetainText, normalizeGroupMessage } from './event.js';
import { coverageRows, gapsFor, unionGaps } from './coverage.js';
import { getGroupName } from '../../utils/group-name.js';
import {
  initHistoryGuard, ensureRequest, isRiskError, trip, fail as failGroup, success as succeedGroup,
  historyDelay
} from './history-guard.js';

let running = false;

export function isBackfillRunning() { return running; }

// 历史接口的可回取下界：同一位置连续两轮都“只剩锚点”才落库，避免把临时异常当成永久边界。
// 落库后 metricsFrom/textFrom 会以它为下界，补录不再反复重试同一段不可达区间。
export function noteHistoryFloor(recorder, gid, candidateAt) {
  const store = recorder.store;
  const candidateKey = 'floor_candidate:' + gid;
  const hitsKey = 'floor_hits:' + gid;
  const previous = Number(store.maintenance(candidateKey) || 0);
  const hits = Number(store.maintenance(hitsKey) || 0);
  const count = previous && Math.abs(previous - candidateAt) <= 6 * 3600 ? hits + 1 : 1;
  store.setMaintenance(candidateKey, candidateAt);
  store.setMaintenance(hitsKey, count);
  if (count < 2) return { confirmed: false, hits: count };
  store.setHistoryFloor(gid, Math.min(previous, candidateAt), 'protocol');
  store.setMaintenance(candidateKey, '');
  store.setMaintenance(hitsKey, '');
  store.clearGapScan(gid, 0);
  store.clearRecoveryAnchors(gid);
  store.setMaintenance('recovery_gap:' + gid, '');
  return { confirmed: true, hits: count };
}

// 历史接口优化的能力探测：`disable_get_url` / `parse_mult_msg` 是 NapCat 私有参数，
// 只对「TRSS OneBotv11 + NapCat」启用；其他协议实现一律走适配器标准接口。
// 注意这是性能优化，不是功能依赖：探测失败或调用异常都会自动回退到 group.getChatHistory。
const optimizeCache = new WeakMap(); // bot -> Promise<boolean>

function supportsHistoryOptimize(group) {
  const bot = group?.bot;
  let cached = optimizeCache.get(bot);
  if (!cached) {
    cached = (async () => {
      try {
        const adapter = bot?.adapter;
        if (typeof bot?.sendApi !== 'function' || typeof adapter?.parseMsg !== 'function') return false;
        if (adapter.id !== 'QQ' || adapter.name !== 'OneBotv11') return false;
        const info = await bot.sendApi('get_version_info');
        return /napcat/i.test(String(info?.app_name ?? info?.app_full_name ?? ''));
      } catch { return false; }
    })();
    optimizeCache.set(bot, cached);
  }
  return cached;
}

// SnowLuma（NTQQ hook，OneBot11）：get_group_msg_history 用 message_id 定位锚点（0=最新），
// 不是 NapCat 的 message_seq。按原始 message_seq 传会被忽略，导致每页都返回最新页。
const snowlumaCache = new WeakMap();
const snowlumaMessageIds = new Map(); // `${gid}:${message_seq}` -> message_id

function supportsSnowLumaHistory(group) {
  const bot = group?.bot;
  let cached = snowlumaCache.get(bot);
  if (!cached) {
    cached = (async () => {
      try {
        if (typeof bot?.sendApi !== 'function') return false;
        const info = await bot.sendApi('get_version_info');
        const name = String(info?.app_name ?? info?.app_full_name ?? info?.data?.app_name ?? '');
        return /snowluma/i.test(name);
      } catch { return false; }
    })();
    snowlumaCache.set(bot, cached);
  }
  return cached;
}

function snowlumaAnchorId(gid, seq) {
  if (!seq) return 0;
  const mapped = snowlumaMessageIds.get(Number(gid) + ':' + Number(seq));
  return mapped !== undefined ? mapped : 0;
}

function rememberSnowlumaMessages(gid, messages) {
  for (const item of messages) {
    const seq = Number(item?.message_seq);
    const id = item?.message_id;
    if (!Number.isSafeInteger(seq) || seq <= 0 || id === undefined || id === null) continue;
    snowlumaMessageIds.set(Number(gid) + ':' + seq, id);
  }
  if (snowlumaMessageIds.size > 20000) snowlumaMessageIds.clear();
}

async function snowlumaHistoryPage(group, seq, count) {
  const bot = group.bot;
  const gid = Number(group.group_id);
  const data = await bot.sendApi('get_group_msg_history', {
    group_id: gid,
    message_id: snowlumaAnchorId(gid, seq),
    count,
    reverse_order: true,
    reverseOrder: true
  });
  const payload = Array.isArray(data?.messages) ? data : (Array.isArray(data?.data?.messages) ? data.data : null);
  const messages = payload?.messages;
  if (!Array.isArray(messages)) throw new Error('历史接口未返回消息列表');
  for (const item of messages) {
    if (item?.message && typeof bot.adapter?.parseMsg === 'function') item.message = bot.adapter.parseMsg(item.message);
  }
  rememberSnowlumaMessages(gid, messages);
  return messages;
}

// NapCat 下不解析媒体 URL、不展开合并转发：我们只统计条数与类型，避免客户端内存/CPU 被大页拖爆。
async function optimizedHistoryPage(group, seq, count) {
  const bot = group.bot;
  const data = await bot.sendApi('get_group_msg_history', {
    group_id: Number(group.group_id),
    message_seq: seq || undefined,
    count,
    reverseOrder: true,
    disable_get_url: true,
    parse_mult_msg: false
  });
  const messages = Array.isArray(data?.messages) ? data.messages : null;
  if (!messages) throw new Error('历史接口未返回消息列表');
  for (const item of messages) if (item?.message) item.message = bot.adapter.parseMsg(item.message);
  return messages;
}

function historyPage(group, seq, timeoutMs = 45000, count = 3500) {
  const request = async () => {
    if (group?.bot && await supportsHistoryOptimize(group)) {
      try {
        return await optimizedHistoryPage(group, seq, count);
      } catch (err) {
        if (err?.code === 'HISTORY_TIMEOUT') throw err;
        // 该号/该协议不认这些私有参数：永久回退标准接口，避免每页重复失败。
        optimizeCache.set(group.bot, Promise.resolve(false));
      }
    }
    if (group?.bot && await supportsSnowLumaHistory(group)) {
      try {
        return await snowlumaHistoryPage(group, seq, count);
      } catch (err) {
        if (err?.code === 'HISTORY_TIMEOUT') throw err;
        // 该号/该协议不接受 message_id 方式：回退标准接口
        snowlumaCache.set(group.bot, Promise.resolve(false));
      }
    }
    return group.getChatHistory(seq || undefined, count, true);
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new Error('历史接口超时');
      err.code = 'HISTORY_TIMEOUT';
      reject(err);
    }, timeoutMs);
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    Promise.resolve().then(request).then(value => done(resolve, value), err => done(reject, err));
  });
}

async function readHistoryPage(group, seq, timeoutMs, state, fallback = true) {
  // state.cap：自动补录的小页模式。大页会让 NapCat 逐条解析媒体/引用，上千条一页可能把 WS 卡断。
  const cap = Number.isSafeInteger(state?.cap) && state.cap > 0 ? Math.min(3500, state.cap) : 0;
  const ladder = cap ? [cap, 200, 100, 50].filter((value, index, list) => value <= cap && list.indexOf(value) === index)
    : [1000, 2000, 3000, 3500];
  const preferred = state?.count && ladder.includes(state.count) ? state.count : ladder[0];
  const counts = fallback ? [preferred, ...ladder.filter(count => count < preferred)] : [preferred];
  let last;
  for (const count of counts) {
    try {
      const history = await historyPage(group, seq, Math.min(timeoutMs, 20000), count);
      if (state) {
        state.count = cap ? count : (count < 3500 ? (ladder.find(value => value > count) || 3500) : 3500);
        state.good = 0;
      }
      return history;
    } catch (err) {
      last = err;
      if (err?.code !== 'HISTORY_TIMEOUT') throw err;
      if (state) {
        state.good = 0;
        state.count = [...ladder].reverse().find(value => value < count) || ladder.at(-1);
      }
    }
  }
  throw last;
}

// 只接受能无损表示的序号。遇到不支持的协议页时保留断点。
function sequence(value) {
  const n = Number(value);
  if (value == null || !/^\d+$/.test(String(value)) || (!Number.isSafeInteger(n) || n <= 0)) throw new Error('历史页缺少有效 message_seq');
  return n;
}

export async function backfillGroup(recorder, group, gid, self, days, pause = wait, task = null) {
  if (running) {
    const err = new Error('已有补录任务正在执行');
    err.code = 'BACKFILL_BUSY';
    throw err;
  }
  if (!recorder || typeof group?.getChatHistory !== 'function' || !self) throw new Error('当前账号或协议不支持群历史');
  const { config } = recorder;
  if (!Number.isSafeInteger(days) || days < 1 || days > config.messageStatsRetentionDays) throw new Error('天数须在指标保留期以内');
  const allowed = () => (task ? config.messageStatsBackfill === 'on' : config.messageStatsBackfill !== 'off') && !recorder.closed && recorder.phase === '就绪' && config.messageStatsEnabled &&
    recorder.isGroupAllowed(Number(gid), config) && !config.messageStatsExcludeGroups.includes(Number(gid));
  running = true;
  try {
    await recorder.start();
    initHistoryGuard(recorder.store);
    if (!allowed()) throw new Error('本群采集未启用或数据库未就绪');
    const retainText = canRetainText(config, Number(gid));
    // Previously completed metrics-only jobs must not hide pages whose text is still missing.
    const kind = task?.kind === -2 && retainText ? -3 : task?.kind;
    const key = [Number(gid), String(self), kind ?? (retainText ? 'text:' + days : days)];
    const saved = recorder.store.historyProgress(...key);
    const now = Math.floor(Date.now() / 1000);
    const pending = saved && saved.seq !== null;
    if (task?.kind === -2 && saved && !pending) return true;
    const upper = pending ? saved.upper_at : now;
    const lower = Math.max(pending ? saved.lower_at : task?.since ?? upper - days * 86400,
      now - config.messageStatsRetentionDays * 86400, task ? upper - days * 86400 : 0, task?.resume ?? 0);
    // 旧断点只有短 ID，无法证明它是该页最早的一条；沿用原区间，从首页重新校准。
    const match = /^v2:(-?\d+):(\d+)$/.exec(saved?.seq ?? '');
    let seq = match ? Number(match[1]) : undefined;
    let before = match ? sequence(match[2]) : Infinity;
    let inserted = 0, skipped = 0, textsWritten = 0;
    if (!task || !pending) recorder.info('发言补录开始：群 ' + getGroupName(gid) + '(' + gid + ')' + '，回溯 ' + days + ' 天，游标 ' + (seq ?? '首页'));
    const deadline = Date.now() + 20 * 60000;
    let invalidTotal = 0;
    let anchorResets = 0;
    for (let page = 1; page <= (task ? 1 : 200) && Date.now() < deadline; page++) {
      if (!allowed()) throw new Error('采集状态已改变');
      let history;
      for (;;) {
        try {
          ensureRequest(Number(gid));
          history = await historyPage(group, seq, 20000);
          break;
        } catch (err) {
          // 断点消息可能已被撤回/删除；继续用旧锚点会每轮都报“消息xxx不存在”。
          if (seq && anchorResets < 2 && /不存在|not\s*found|not\s*exist/i.test(String(err?.message ?? err?.errstr ?? err))) {
            anchorResets++;
            recorder.store.resetProgress(Number(gid), String(self), key[2]);
            recorder.info('发言补录断点已失效，重置到最新页：群 ' + getGroupName(gid) + '(' + gid + ')，锚点 ' + seq);
            await pause(historyDelay());
            seq = undefined;
            before = Infinity;
            continue;
          }
          throw err;
        }
      }
      if (Boolean(canRetainText(config, Number(gid))) !== Boolean(retainText)) throw new Error('正文采集设置已改变，请按新设置继续补录');
      if (!Array.isArray(history)) throw new Error('历史接口未返回消息列表');
      if (!allowed()) throw new Error('采集状态已改变');
      if (task && recorder.store.observeGroup(Number(gid), true, Math.floor(Date.now() / 1000)) !== task.resume) throw new Error('本群采集范围已改变');
      const rows = [];
      let oldest = Infinity, nextOrder = Infinity, next, invalid = 0;
      for (const item of history) {
        if (item.group_id != null && Number(item.group_id) !== Number(gid)) throw new Error('历史接口返回了其他群的数据');
        // 单条坏数据不能堵死整页：分页锚点/时间/解析失败只跳过该条，并单独计数。
        let order, anchor;
        try {
          // NapCat 的接口按 message_seq（短 ID）取页，群内顺序由 real_seq 决定。
          order = sequence(item.real_seq ?? item.message_seq);
          anchor = Number(item.message_seq);
          if (!Number.isSafeInteger(anchor) || anchor === 0) throw new Error('历史页缺少可用的分页消息 ID');
        } catch {
          invalid++;
          continue;
        }
        if (order < nextOrder) {
          nextOrder = order;
          next = anchor;
        }
        const time = Number(item.time);
        if (!Number.isSafeInteger(time) || time <= 0) {
          // 时间无效的行不能写入，但它的序号仍可用于推进分页。
          invalid++;
          continue;
        }
        oldest = Math.min(oldest, time);
        if (time < lower || time > upper) continue;
        let row;
        try {
          row = normalizeGroupMessage({ ...item, group_id: gid, self_id: self, message_type: 'group' },
            config, recorder.isGroupAllowed);
        } catch {
          invalid++;
          continue;
        }
        if (row?.message_id != null) rows.push(row);
        else if (row) skipped++;
      }
      if (history.length && nextOrder === Infinity) throw new Error('历史页没有可用的分页锚点（当前协议端未返回 message_seq/real_seq），已保留断点');
      const onlyAnchor = history.length === 1 && next === seq && nextOrder === before;
      if (history.length && !onlyAnchor && nextOrder >= before) throw new Error('历史页没有更早的群序号，已保留断点（上一页 ' + before + '，本页 ' + nextOrder + '）');
      const done = history.length === 0 || oldest < lower || nextOrder === 1 || onlyAnchor;
      const result = recorder.store.write(rows, config, { key, lower, upper, seq: done ? null : 'v2:' + next + ':' + nextOrder, done, automatic: Boolean(task) });
      inserted += result.inserted;
      textsWritten += result.textsWritten;
      invalidTotal += invalid;
      succeedGroup(Number(gid));
      if (done || (task ? task.page : page) % 10 === 0) recorder.info('群 ' + getGroupName(gid) + '(' + gid + ')' + ' 发言补录第 ' + (task?.page ?? page) + ' 页，新增指标 ' + inserted + ' 条，跳过坏数据 ' + invalid + ' 条');
      if (task) return done;
      if (done) return '本群可读取的历史已补至时间下界或接口末尾，本轮新增 ' + inserted + ' 条，跳过无稳定 ID ' + skipped + ' 条、坏数据 ' + invalid + ' 条';
      seq = next;
      before = nextOrder;
      await pause(historyDelay());
    }
    return '本轮新增 ' + inserted + ' 条，跳过坏数据 ' + invalidTotal + ' 条，补录未完成，再发相同指令可继续';
  } catch (err) {
    if (err?.code !== 'BACKFILL_COOLDOWN' && err?.code !== 'BACKFILL_QUARANTINE') {
      if (isRiskError(err)) trip(err.message);
      else if (task) failGroup(Number(gid));
    }
    throw err;
  } finally { running = false; }
}

export async function backfillCoverage(recorder, group, gid, self, days, pause = wait, options = {}) {
  if (running) {
    const err = new Error('已有补录任务正在执行');
    err.code = 'BACKFILL_BUSY';
    throw err;
  }
  if (!recorder || typeof group?.getChatHistory !== 'function' || !self) throw new Error('当前账号或协议不支持群历史');
  const { config } = recorder;
  if (!Number.isSafeInteger(days) || days < 1 || days > config.messageStatsRetentionDays) throw new Error('天数须在指标保留期以内');
  const allowed = () => !recorder.closed && recorder.phase === '就绪' && config.messageStatsEnabled &&
    config.messageStatsBackfill !== 'off' && recorder.isGroupAllowed(Number(gid), config) &&
    !config.messageStatsExcludeGroups.includes(Number(gid));
  running = true;
  try {
    await recorder.start();
    initHistoryGuard(recorder.store);
    if (!allowed()) throw new Error('本群采集未启用或数据库未就绪');
    const gidNumber = Number(gid);
    const now = Number.isSafeInteger(options.now) && options.now > 0 ? options.now : Math.floor(Date.now() / 1000);
    const minFrom = Number.isSafeInteger(options.minFrom) ? options.minFrom : 0;
    const maxPages = Number.isSafeInteger(options.maxPages) && options.maxPages > 0 ? options.maxPages : 200;
    const maxGaps = Number.isSafeInteger(options.maxGaps) && options.maxGaps > 0 ? options.maxGaps : 0;
    const storedFloor = recorder.store.historyFloor(gidNumber) ?? 0;
    const ignoreFloor = options.ignoreFloor === true;
    const floor = ignoreFloor ? 0 : storedFloor;
    const ignoreEmptyCoverage = options.ignoreEmptyCoverage === true;
    const coverageOptions = ignoreEmptyCoverage ? { ignoreEmpty: true } : {};
    const metricsFrom = Math.max(now - days * 86400, now - config.messageStatsRetentionDays * 86400, minFrom, floor);
    const retainText = canRetainText(config, gidNumber);
    const textFrom = retainText ? Math.max(now - days * 86400, now - config.messageStatsTextRetentionDays * 86400,
      now - config.messageStatsRetentionDays * 86400, minFrom, floor) : now;
    recorder.store.pruneGapScans(gidNumber);
    const metricsGaps = gapsFor(metricsFrom, now, coverageRows(recorder.store, gidNumber, 'metrics', now, coverageOptions));
    const textGaps = retainText ? gapsFor(textFrom, now, coverageRows(recorder.store, gidNumber, 'text', now, coverageOptions)) : [];
    let gaps = unionGaps(metricsGaps, textGaps).sort((a, b) => b.to - a.to);
    // 自动补录“近期小空洞”模式：只处理窗口内、且时长不超过上限的洞；
    // 大洞/旧洞跳过，留给主人手动 #kh补录N天。
    const gapSince = Number.isSafeInteger(options.gapSince) ? options.gapSince : 0;
    const maxGapSeconds = Number.isSafeInteger(options.maxGapSeconds) && options.maxGapSeconds > 0 ? options.maxGapSeconds : 0;
    let skippedGaps = 0;
    if (gapSince > 0 || maxGapSeconds > 0) {
      gaps = gaps.filter(gap => {
        if (gapSince > 0 && gap.to < gapSince) return false;
        if (maxGapSeconds > 0 && gap.to - gap.from > maxGapSeconds) return false;
        return true;
      });
      skippedGaps = unionGaps(metricsGaps, textGaps).length - gaps.length;
    }
    if (!gaps.length) {
      if (skippedGaps > 0) {
        return '没有需要自动补录的近期小空洞（跳过 ' + skippedGaps + ' 段过大或过旧的空洞，可用 #kh补录N天 手动补）';
      }
      return '目标范围已全部覆盖（' + new Date(metricsFrom * 1000).toLocaleString('zh-CN') + ' 至 ' +
        new Date(now * 1000).toLocaleString('zh-CN') + '），无需补录';
    }
    if (maxGaps && gaps.length > maxGaps) {
      recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 空洞 ' + gaps.length + ' 段，本轮只处理最近 ' + maxGaps + ' 段');
      gaps = gaps.slice(0, maxGaps);
    }
    if (typeof options.onPlan === 'function') await options.onPlan(gaps);
    const sessionMinutes = Math.min(Math.max(Number.isSafeInteger(options.sessionMinutes) ? options.sessionMinutes : 40, 5), 180);
    const deadline = Date.now() + sessionMinutes * 60000;
    let pageSize = Number.isSafeInteger(options.pageSize) && options.pageSize > 0 ? Math.min(3500, options.pageSize) : 0;
    if (pageSize && options.adaptivePageSize) {
      // 环境友好（NapCat 私有接口）时用大页，其它协议端压到 200，避免大页触发适配器超时/风控
      const friendly = await supportsHistoryOptimize(group).catch(() => false);
      if (!friendly) pageSize = Math.min(pageSize, 200);
    }
    const pageState = pageSize ? { count: pageSize, cap: pageSize } : { count: 1000 };
    const historyFallback = options.historyFallback !== false;
    // 连续超时/断线保护：NapCat 被大页压住时请求会整片超时，继续扫射只会把
    // 适配器（60s 超时即 ws.terminate）和协议端拖进断连风暴，所以直接停轮 + 冷却。
    const maxTimeouts = Number.isSafeInteger(options.maxTimeouts) && options.maxTimeouts > 0 ? options.maxTimeouts : 6;
    const alive = typeof options.alive === 'function' ? options.alive : null;
    let consecutiveTimeouts = 0;
    const ensureOnline = () => {
      if (!alive || alive()) return;
      trip('协议端连接断开', 5 * 60 * 1000);
      throw Object.assign(new Error('协议端连接已断开，暂停本轮补录'), { code: 'BACKFILL_OFFLINE' });
    };
    recorder.info('覆盖补录开始：群 ' + getGroupName(gid) + '(' + gid + ')，目标 ' + days + ' 天，待补 ' +
      gaps.length + ' 段，单轮上限 ' + sessionMinutes + ' 分钟');
    let pages = 0, inserted = 0, skipped = 0, invalidTotal = 0, gapCount = 0, rawTotal = 0, boundary = false, noSequence = false, forcedFloorConfirmed = false;
    const mark = (from, to, source = 'backfill') => {
      if (!(from < to)) return;
      const mFrom = Math.max(from, metricsFrom), mTo = Math.min(to, now);
      if (mFrom < mTo) recorder.store.addCoverage(gidNumber, 'metrics', mFrom, mTo, source);
      if (retainText) {
        const tFrom = Math.max(from, textFrom), tTo = Math.min(to, now);
        if (tFrom < tTo) recorder.store.addCoverage(gidNumber, 'text', tFrom, tTo, source);
      }
    };
    const coveredGaps = new Set();
    // 同一页可能完整包含多个空洞：整页消息一次写/标完，避免每个空洞都重拉同一页
    const coverGapsFromPage = (history, pageOldest, pageNewest, fromIndex = 0) => {
      if (!Array.isArray(history) || !history.length || !pageOldest || !pageNewest) return 0;
      let count = 0;
      for (let i = fromIndex; i < gaps.length; i++) {
        const item = gaps[i];
        if (coveredGaps.has(item)) continue;
        if (!(pageOldest <= item.from && pageNewest >= item.to)) continue;
        const rows = [];
        for (const raw of history) {
          const time = Number(raw?.time);
          if (!Number.isSafeInteger(time) || time < item.from || time >= item.to) continue;
          try {
            const row = normalizeGroupMessage({ ...raw, group_id: gidNumber, self_id: self, message_type: 'group' },
              config, recorder.isGroupAllowed);
            if (row?.message_id != null) rows.push(row);
          } catch { /* 坏数据不影响其它消息 */ }
        }
        if (rows.length) inserted += recorder.store.write(rows, config).inserted;
        mark(item.from, item.to);
        recorder.store.clearGapScan(gidNumber, item.to);
        coveredGaps.add(item);
        gapCount++;
        count++;
      }
      return count;
    };
    // 近期多个小空洞常常来自同一批 live 断线。先共用一次最新页判空，
    // 避免为每个几秒的空洞重复拉同一页 99 条消息。
    const batchGaps = gaps;
    ensureOnline();
    if (batchGaps.length >= 2 && pages < maxPages && Date.now() < deadline) {
      ensureRequest(gidNumber);
      try {
        const recentAnchor = recorder.store.latestMessageSeq(gidNumber);
        const batchCount = pageSize > 0 ? pageSize : 200;
        const recentHistory = await historyPage(group, recentAnchor ?? undefined, Math.min(options.historyTimeout ?? 45000, 20000), batchCount);
        if (!Array.isArray(recentHistory)) throw new Error('历史接口未返回消息列表');
        pages++;
        rawTotal += recentHistory.length;
        const recentTimes = recentHistory.map(item => Number(item.time)).filter(Number.isFinite);
        const pageFrom = recentTimes.length ? Math.min(...recentTimes) : 0;
        const pageTo = recentTimes.length ? Math.max(...recentTimes) : 0;
        const covered = [];
        for (const item of batchGaps) {
          const inside = recentTimes.some(time => time >= item.from && time < item.to);
          // 空页只在“刚刚的空洞”上可信；旧区间遇到空页按主循环规则保留
          if ((!recentTimes.length && now - item.to <= 600) ||
            (recentTimes.length && (pageTo < item.from ||
              (pageFrom <= item.from && pageTo >= item.to && !inside)))) {
            mark(item.from, item.to, 'empty');
            recorder.store.clearGapScan(gidNumber, item.to);
            covered.push(item);
            coveredGaps.add(item);
          }
        }
        const coveredByMessages = coverGapsFromPage(recentHistory, pageFrom, pageTo, 0);
        if (coveredByMessages) {
          recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 最新页同时覆盖 ' + coveredByMessages + ' 段空洞');
        }
        if (covered.length || coveredByMessages) {
          gaps = gaps.filter(item => !coveredGaps.has(item));
        }
        if (covered.length) {
          recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 近期空洞共用最新页判空，关闭 ' +
            covered.length + ' 段');
        }
        // 剩下的洞都比本页更旧：把本页最老消息的锚点记给它们，主循环直接从更旧一页开始，不再重拉最新页
        let batchOldest = null;
        for (const raw of recentHistory) {
          const time = Number(raw?.time);
          const seq = Number(raw?.message_seq);
          if (!Number.isSafeInteger(time) || time <= 0 || !Number.isSafeInteger(seq) || seq <= 0) continue;
          if (!batchOldest || time < batchOldest.time) batchOldest = { time, seq };
        }
        if (batchOldest) {
          for (const item of gaps) {
            if (item.from < pageFrom) recorder.store.saveGapScan(gidNumber, item.to, batchOldest.seq);
          }
        }
      } catch (err) {
        recorder.log('群 ' + getGroupName(gid) + '(' + gid + ') 空洞批量判空失败，逐段处理：' + err.message);
      }
    }
    let chainAnchor = null;
    let chainCandidates = [];
    let sampleNextGap = false;
    const groupScan = recorder.store.gapScan(gidNumber, 0);
    const groupScanAt = groupScan?.anchor_seq ? recorder.store.anchorTime(gidNumber, groupScan.anchor_seq) : 0;
    let recoveryAnchors = [];
    if (groupScan?.anchor_seq && groupScanAt >= gaps[0].to) {
      chainAnchor = groupScan.anchor_seq;
      recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 从全局回填游标续跑' +
        (groupScanAt ? '，锚点时间 ' + new Date(groupScanAt * 1000).toLocaleString('zh-CN') : ''));
    }
    for (let gapIndex = 0; gapIndex < gaps.length; gapIndex++) {
      const gap = gaps[gapIndex];
      if (coveredGaps.has(gap)) continue;
      if (pages >= maxPages || Date.now() >= deadline) break;
      if (chainAnchor != null) {
        const chainAt = recorder.store.anchorTime(gidNumber, chainAnchor);
        if (chainAt && chainAt < gap.to) {
          chainAnchor = null;
          chainCandidates = [];
        }
      }
      const groupNow = recorder.store.gapScan(gidNumber, 0);
      const groupNowAt = groupNow?.anchor_seq ? recorder.store.anchorTime(gidNumber, groupNow.anchor_seq) : 0;
      if (groupNowAt && groupNowAt >= gap.to) {
        const chainAt = chainAnchor != null ? recorder.store.anchorTime(gidNumber, chainAnchor) : 0;
        if (!chainAt || groupNowAt < chainAt) {
          chainAnchor = groupNow.anchor_seq;
          chainCandidates = [];
          recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 切换到全局游标：' +
            new Date(groupNowAt * 1000).toLocaleString('zh-CN'));
        }
      }
      const savedScan = recorder.store.gapScan(gidNumber, gap.to);
      const savedAt = savedScan?.anchor_seq ? recorder.store.anchorTime(gidNumber, savedScan.anchor_seq) : 0;
      // recovery 锚点按 gap 打标签：近期小空洞的页不能覆盖老缺口的续跑锚点，
      // 否则老缺口冷启动时会被“最近页候选锚点”引回最新页。无标签的旧数据兼容读取一次。
      const recoveryTag = recorder.store.maintenance('recovery_gap:' + gidNumber);
      recoveryAnchors = !recoveryTag || recoveryTag === String(gap.to) ? recorder.store.recoveryAnchors(gidNumber) : [];
      let sampledGap = false;
      if (sampleNextGap) {
        chainAnchor = null;
        chainCandidates = recorder.store.sampleGapAnchors(gidNumber, gap.from, gap.to);
        sampleNextGap = false;
        sampledGap = true;
        recorder.info('上一段锚点耗尽，顺延到下一段并按比例抽取 ' + chainCandidates.length + ' 个锚点：群 ' +
          getGroupName(gid) + '(' + gid + ')');
      }      let anchor, latestPage;
      if (chainAnchor != null || chainCandidates.length) {
        anchor = chainCandidates.length ? chainCandidates.shift() : chainAnchor;
        latestPage = false;
      } else {
        anchor = savedScan?.anchor_seq ?? null;
        latestPage = !savedScan && anchor == null;
        if (savedScan) {
          recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 从 gap_scan 游标续跑' +
            (savedAt ? '，锚点时间 ' + new Date(savedAt * 1000).toLocaleString('zh-CN') : ''));
        }
      }
      let timeoutRetries = 0;
      let latestTried = false;
      let warmResumeTried = false;
      let beforeOrder = Infinity;
      let done = false;
      let gapPages = 0;
      let lastGoodAnchor = null;
      let anchorLost = false;
      gapCount++;
      while (pages < maxPages && Date.now() < deadline) {
        ensureOnline();
        if (!allowed()) throw new Error('采集状态已改变');
        const pageNo = pages + 1;
        if (typeof options.onPage === 'function') { try { options.onPage(gidNumber, pageNo); } catch { /* ignore */ } }
        recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 补录第 ' + pageNo +
          ' 页请求中，目标区间 ' + new Date(gap.from * 1000).toLocaleString('zh-CN') +
          ' → ' + new Date(gap.to * 1000).toLocaleString('zh-CN'));
        ensureRequest(gidNumber);
        let history;
        for (;;) {
          try {
            history = await readHistoryPage(group, anchor, options.historyTimeout ?? 45000, pageState, historyFallback);
            consecutiveTimeouts = 0;
            break;
          } catch (err) {
            if (err?.code === 'HISTORY_TIMEOUT') {
              ensureOnline();
              consecutiveTimeouts++;
              if (consecutiveTimeouts >= maxTimeouts) {
                trip('历史接口连续超时 ' + consecutiveTimeouts + ' 次', 10 * 60 * 1000);
                throw Object.assign(new Error('历史接口连续超时 ' + consecutiveTimeouts + ' 次，暂停本轮补录'), {
                  code: 'BACKFILL_TIMEOUT'
                });
              }
            }
            if (err?.code === 'HISTORY_TIMEOUT' && chainCandidates.length) {
              recorder.info('分页超时，改用本页候选锚点：群 ' + getGroupName(gid) + '(' + gid + ')');
              await pause(historyDelay());
              anchor = chainCandidates.shift();
              continue;
            }            if (err?.code === 'HISTORY_TIMEOUT' && timeoutRetries < (options.historyRetries ?? 1)) {
              timeoutRetries++;
              recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 第 ' + (pages + 1) + ' 页超时，稍后重试');
              await pause(historyDelay());
              continue;
            }
            if (anchor && /不存在|not\s*found|not\s*exist/i.test(String(err?.message ?? err?.errstr ?? err))) {
              if (chainCandidates.length) {
                recorder.info('链式锚点失效，尝试本页更早候选：群 ' + getGroupName(gid) + '(' + gid + ')');
                await pause(historyDelay());
                anchor = chainCandidates.shift();
                continue;
              }
              if (sampledGap) {
                anchorLost = true;
                break;
              }
              if (!latestTried && gapPages === 0) {
                let recovered = false;
                // NapCat 重启后进程内 message_seq 映射会清空，旧全局游标和 recovery 锚点都会变成“不存在”。
                // 先用同一个空洞上一轮留下的断点锚点（上一轮最后成功页的边界锚点，仍在映射里）续跑，
                // 避免直接退回最新页、把已覆盖的整段区间每轮重扫一遍。
                if (!warmResumeTried && savedScan?.anchor_seq && savedScan.anchor_seq !== anchor) {
                  warmResumeTried = true;
                  recorder.info('全局锚点失效，改从上一轮断点续跑：群 ' + getGroupName(gid) + '(' + gid + ')' +
                    (savedAt ? '，锚点时间 ' + new Date(savedAt * 1000).toLocaleString('zh-CN') : ''));
                  await pause(historyDelay());
                  anchor = savedScan.anchor_seq;
                  latestPage = false;
                  recovered = true;
                }
                while (!recovered && recoveryAnchors.length) {
                  const next = recoveryAnchors.shift();
                  if (next === anchor) continue;
                  recorder.info('起始锚点失效，改用最近页候选锚点：群 ' + getGroupName(gid) + '(' + gid + ')');
                  await pause(historyDelay());
                  anchor = next;
                  latestPage = false;
                  recovered = true;
                  break;
                }
                if (recovered) continue;
                latestTried = true;
                latestPage = true;
                recorder.info('起始锚点失效，退回最新页：群 ' + getGroupName(gid) + '(' + gid + ')');
                await pause(historyDelay());
                anchor = undefined;
                continue;
              }
              if (gapPages > 0) {
                if (lastGoodAnchor != null) recorder.store.saveGapScan(gidNumber, gap.to, lastGoodAnchor);
                else recorder.store.clearGapScan(gidNumber, gap.to);
                recorder.log('群 ' + getGroupName(gid) + '(' + gid + ') 页边界候选耗尽，保留上一页锚点，本轮暂不继续');
                anchorLost = true;
                break;
              }
              throw Object.assign(new Error('历史接口无法定位该区间：锚点消息不存在，可能已超出协议端可回取范围'),
                { code: 'ANCHOR_UNAVAILABLE' });
            }
            throw err;
          }
        }
        if (boundary || anchorLost) break;
        pages++;
        gapPages++;
        lastGoodAnchor = anchor;
        const orderedSeqs = [...history].sort((a, b) => Number(b.time) - Number(a.time))
          .map(item => Number(item.message_seq)).filter(value => Number.isSafeInteger(value) && value > 0);
        const progressAt = lastGoodAnchor != null ? recorder.store.anchorTime(gidNumber, lastGoodAnchor) : 0;
        const currentGlobal = recorder.store.gapScan(gidNumber, 0);
        const currentGlobalAt = currentGlobal?.anchor_seq ? recorder.store.anchorTime(gidNumber, currentGlobal.anchor_seq) : 0;
        // 只为本轮最老的那个 gap 维护 recovery 锚点（跨轮续跑用的“暖锚点”）：
        // 近期小空洞的页不能覆盖它，否则老缺口冷启动会退回最新页（T53 的回归点）。
        // 全局游标仍然只在向更旧推进时更新，避免近期小空洞覆盖深层进度。
        if (gapIndex === gaps.length - 1 && orderedSeqs.length) {
          const recovery = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]
            .map(ratio => orderedSeqs[Math.floor((orderedSeqs.length - 1) * ratio)])
            .filter((value, index, list) => value && list.indexOf(value) === index);
          recorder.store.saveRecoveryAnchors(gidNumber, recovery);
          recorder.store.setMaintenance('recovery_gap:' + gidNumber, gap.to);
          recoveryAnchors = recovery;
        }
        if (progressAt && (!currentGlobalAt || progressAt <= currentGlobalAt)) {
          recorder.store.saveGapScan(gidNumber, 0, lastGoodAnchor);
        }
        let pageInserted = 0;
        if (!Array.isArray(history)) throw new Error('历史接口未返回消息列表');
        rawTotal += history.length;
        const pageTimes = history.map(item => Number(item.time)).filter(Number.isFinite);
        const pageOldest = pageTimes.length ? Math.min(...pageTimes) : 0;
        const pageNewest = pageTimes.length ? Math.max(...pageTimes) : 0;
        const pageRange = pageTimes.length ? new Date(pageOldest * 1000).toLocaleString('zh-CN') +
          ' → ' + new Date(pageNewest * 1000).toLocaleString('zh-CN') : '未知';
        const sharedCovered = coverGapsFromPage(history, pageOldest, pageNewest, gapIndex + 1);
        if (sharedCovered) {
          recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 本页同时覆盖 ' + sharedCovered + ' 个更早空洞');
        }
        if (pageNewest && pageNewest < gap.from) {
          if (latestPage) {
            mark(gap.from, gap.to, 'empty');
            recorder.store.clearGapScan(gidNumber, gap.to);
            recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 历史页最新 ' +
              new Date(pageNewest * 1000).toLocaleString('zh-CN') + ' 早于区间下界，确认无消息，标记为空覆盖');
          } else {
            recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 历史页最新 ' +
              new Date(pageNewest * 1000).toLocaleString('zh-CN') + ' 早于区间下界，保留空洞');
          }
          done = true;
          break;
        }
        if (Boolean(canRetainText(config, gidNumber)) !== retainText) throw new Error('正文采集设置已改变，请按新设置继续补录');
        const rows = [];
        let oldest = Infinity, nextOrder = Infinity, nextAnchor = null, invalid = 0;
        let pageRows = 0, pageBot = 0, pageOutside = 0, pageFiltered = 0, pageSkipped = 0;
        for (const item of history) {
          let order, anchorId;
          try {
            order = sequence(item.real_seq ?? item.message_seq);
            anchorId = Number(item.message_seq);
            if (!Number.isSafeInteger(anchorId) || anchorId === 0) throw new Error('缺少分页锚点');
          } catch { invalid++; continue; }
          if (order < nextOrder) { nextOrder = order; nextAnchor = anchorId; }
          const time = Number(item.time);
          if (!Number.isSafeInteger(time) || time <= 0) { invalid++; continue; }
          oldest = Math.min(oldest, time);
          if (time < gap.from || time >= gap.to) { pageOutside++; continue; }
          if (Number(item.user_id) === Number(self)) pageBot++;
          try {
            const row = normalizeGroupMessage({ ...item, group_id: gidNumber, self_id: self, message_type: 'group' },
              config, recorder.isGroupAllowed);
            if (row?.message_id != null) { rows.push(row); pageRows++; }
            else if (row) { skipped++; pageSkipped++; }
            else pageFiltered++;
          } catch { invalid++; }
        }
        if (history.length && nextOrder === Infinity) {
          noSequence = true;
          recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 历史消息缺少 message_seq/real_seq，当前协议端不支持按序号补录，已保留覆盖断点');
          break;
        }
        const nextAnchors = [...new Set(history
          .map(item => ({ seq: Number(item.message_seq), time: Number(item.time) }))
          .filter(item => Number.isSafeInteger(item.seq) && item.seq > 0 && Number.isFinite(item.time))
          .sort((a, b) => a.time - b.time)
          .map(item => item.seq))];
        if (!nextAnchors.length && nextAnchor) nextAnchors.push(nextAnchor);
        if (nextAnchors.length) {
          chainAnchor = nextAnchors[0];
          const indexes = [0, 1, 2, 3, 4];
          for (let i = 0; i <= 20; i++) indexes.push(Math.floor((nextAnchors.length - 1) * i / 20));
          const candidates = [];
          for (const index of indexes) {
            const value = nextAnchors[index];
            if (value && !candidates.includes(value)) candidates.push(value);
            if (candidates.length >= 25) break;
          }
          chainCandidates = candidates.slice(1);
        }
        const onlyAnchor = history.length === 1 && nextAnchor === anchor && nextOrder === beforeOrder;
        if (history.length && nextOrder >= beforeOrder && !onlyAnchor) throw new Error('历史页没有更早的群序号，已保留覆盖断点');
        if (history.length) beforeOrder = nextOrder;
        if (onlyAnchor) {
          if (oldest < gap.from) {
            mark(gap.from, gap.to);
            recorder.store.clearGapScan(gidNumber, gap.to);
          } else {
            // 页里只剩锚点自己 = 锚点之前没有更早的历史。只有当我们已经翻到已覆盖区间的底部
            // （锚点时间不晚于现有覆盖起点）才把它当作“协议端下界”候选，避免近期小空洞误判。
            const coveredStart = Math.min(...recorder.store.coverage(gidNumber, 'metrics').map(row => row.from_at));
            if (oldest <= coveredStart) {
              const floor = noteHistoryFloor(recorder, gidNumber, oldest);
              if (floor.confirmed) {
                forcedFloorConfirmed = true;
                recorder.store.clearGapScan(gidNumber, gap.to);
                recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 历史接口可回取下界确认为 ' +
                  new Date(oldest * 1000).toLocaleString('zh-CN') + '，后续不再尝试更早区间');
              } else {
                recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 历史页只剩锚点，下界候选 ' +
                  new Date(oldest * 1000).toLocaleString('zh-CN') + '（第 ' + floor.hits + ' 次确认，再发送一次同指令即可确认）');
              }
            } else {
              recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 历史页只剩锚点且未到达区间下界，保留空洞');
            }
          }
          done = true;
          break;
        }
        if (rows.length) {
          pageInserted = recorder.store.write(rows, config).inserted;
          inserted += pageInserted;
        }
        invalidTotal += invalid;
        const pageDuplicates = rows.length - pageInserted;
        if (typeof options.onPage === 'function') { try { options.onPage(gidNumber, pageNo); } catch { /* ignore */ } }
        recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 补录第 ' + pageNo +
          ' 页完成，本页返回 ' + history.length + ' 条消息，区间内 ' + pageRows + ' 条，入库 ' + pageInserted +
          ' 条，重复 ' + pageDuplicates + ' 条，跳过无ID ' + pageSkipped + ' 条，过滤 ' + pageFiltered +
          ' 条（其中 bot ' + pageBot + ' 条），区间外 ' + pageOutside + ' 条，坏数据 ' + invalid +
          ' 条，本轮累计返回 ' + rawTotal + ' 条，本页消息时间 ' + pageRange);
        if (!history.length) {
          if (Math.floor(Date.now() / 1000) - gap.to > 600) {
            throw new Error('历史接口在到达区间下界前返回空页，已保留覆盖断点');
          }
          mark(gap.from, gap.to);
          recorder.store.clearGapScan(gidNumber, gap.to);
          done = true;
          break;
        }
        if (oldest < gap.from) {
          mark(gap.from, gap.to);
          recorder.store.clearGapScan(gidNumber, gap.to);
          done = true;
          break;
        }

        const cursor = Math.min(oldest, gap.to);
        if (cursor < gap.to) mark(cursor, gap.to);
        if (!nextAnchor) throw new Error('历史页没有更早的分页锚点，已保留覆盖断点');
        recorder.store.saveGapScan(gidNumber, gap.to, chainAnchor ?? nextAnchor);
        if (pages >= maxPages) break;
        anchor = chainAnchor ?? nextAnchor;
        await pause(historyDelay());
      }
      if (boundary) break;
      if (anchorLost) { sampleNextGap = true; continue; }
      if (!done) break;
      if (gapIndex < gaps.length - 1 && pages < maxPages && Date.now() < deadline) await pause(historyDelay());
    }
    if (noSequence) {
      return '本轮补录 ' + gapCount + ' 段，读取历史 ' + rawTotal + ' 条，新增指标 ' + inserted +
        ' 条；当前协议端历史消息缺少 message_seq/real_seq，暂不支持按序号补录，已保留未覆盖区间';
    }
    if (boundary) {
      return '本轮补录 ' + gapCount + ' 段，读取历史 ' + rawTotal + ' 条，新增指标 ' + inserted + ' 条；该群可回取历史已到下界，后续不再尝试更早区间';
    }
    const floorAfter = recorder.store.historyFloor(gidNumber) ?? floor;
    // 强制模式本次忽略旧下界；只有本轮重新确认到真实下界时才重新拿它算剩余区间
    const floorNow = ignoreFloor ? (forcedFloorConfirmed ? floorAfter : 0) : floorAfter;
    const effectiveMetricsFrom = floorNow > metricsFrom
      ? Math.max(now - days * 86400, now - config.messageStatsRetentionDays * 86400, minFrom, floorNow)
      : metricsFrom;
    const effectiveTextFrom = retainText && floorNow > floor
      ? Math.max(now - days * 86400, now - config.messageStatsTextRetentionDays * 86400,
        now - config.messageStatsRetentionDays * 86400, minFrom, floorNow)
      : textFrom;
    const remaining = remainCount(recorder.store, gidNumber, retainText, effectiveMetricsFrom, effectiveTextFrom, now, coverageOptions);
    if (!remaining) {
      recorder.store.clearGapScan(gidNumber, 0);
      recorder.store.clearRecoveryAnchors(gidNumber);
      recorder.store.setMaintenance('recovery_gap:' + gidNumber, '');
    }
    const floorNote = floorNow > floor
      ? '；历史接口只能回溯到 ' + new Date(floorNow * 1000).toLocaleString('zh-CN') + '，更早区间无法补录'
      : '';
    return '本轮补录 ' + gapCount + ' 段，读取历史 ' + rawTotal + ' 条，新增指标 ' + inserted + ' 条，跳过无稳定 ID ' + skipped +
      ' 条、坏数据 ' + invalidTotal + ' 条' +
      (remaining ? '；仍有未覆盖区间，可再次发送同一指令继续' : '；目标范围已补齐') + floorNote;
  } catch (err) {
    if (err?.code !== 'BACKFILL_COOLDOWN' && err?.code !== 'BACKFILL_QUARANTINE' && isRiskError(err)) trip(err.message);
    throw err;
  } finally { running = false; }
}

function remainCount(store, gid, retainText, metricsFrom, textFrom, now, coverageOptions = {}) {
  const metrics = gapsFor(metricsFrom, now, coverageRows(store, gid, 'metrics', now, coverageOptions)).length;
  const text = retainText ? gapsFor(textFrom, now, coverageRows(store, gid, 'text', now, coverageOptions)).length : 0;
  return metrics + text;
}

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 20:40:36
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-01 22:04:44
 * @FilePath: /kh-plugin/services/message-stats/backfill.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { setTimeout as wait } from 'node:timers/promises';
import { canRetainText, normalizeGroupMessage } from './event.js';
import { getGroupName } from '../../utils/group-name.js';
import {
  initHistoryGuard, ensureRequest, isRiskError, trip, fail as failGroup, success as succeedGroup,
  historyDelay
} from './history-guard.js';

let running = false;

// 只接受能无损表示的序号。遇到不支持的协议页时保留断点。
function sequence(value) {
  const n = Number(value);
  if (value == null || !/^\d+$/.test(String(value)) || (!Number.isSafeInteger(n) || n <= 0)) throw new Error('历史页缺少有效 message_seq');
  return n;
}

export async function backfillGroup(recorder, group, gid, self, days, pause = wait, task = null) {
  if (running) throw new Error('已有补录任务正在执行');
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
          history = await group.getChatHistory(seq || undefined, 100, true);
          break;
        } catch (err) {
          // 断点消息可能已被撤回/删除；继续用旧锚点会每轮都报“消息xxx不存在”。
          if (seq && anchorResets < 2 && /不存在|not\s*found|not\s*exist/i.test(String(err?.message ?? err?.errstr ?? err))) {
            anchorResets++;
            recorder.store.resetProgress(Number(gid), String(self), key[2]);
            recorder.info('发言补录断点已失效，重置到最新页：群 ' + getGroupName(gid) + '(' + gid + ')，锚点 ' + seq);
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
        // 分页锚点/时间/解析失败只跳过该条，并单独计数。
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
      if (history.length && nextOrder === Infinity) throw new Error('历史页没有可用的分页锚点，已保留断点');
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

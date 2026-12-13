/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 20:40:36
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 00:35:39
 * @FilePath: /kh-plugin/services/message-stats/history-scheduler.js
 * @Description: 发言补录采集范围更新
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { setTimeout as delay } from 'node:timers/promises';
import { canRetainText } from './event.js';
import { backfillCoverage, isBackfillRunning } from './backfill.js';
import { coverageRows, gapsFor } from './coverage.js';
import { getGroupName } from '../../utils/group-name.js';
import { initHistoryGuard, startRound, isCooling, isBlocked, historyDelay, fail as failGroup } from './history-guard.js';

const ROUND_BUDGET_MS = 20 * 60000;
// 自动补录每日硬上限：防止一整天把历史接口打爆（封号事故后加的保险）
const AUTO_DAILY_PAGES = 300;
// 「近期空洞」自动补录：只看最近 3 天内的洞（不限制单段长度，大洞仍建议手动）
const RECENT_WINDOW_SEC = 3 * 86400;

export function scheduleBackfill(bot, recorder, pause = delay) {
  let active = false, stopped = false, booted = false, budgetWarnedKey = null;
  const { config } = recorder;
  const permitted = gid => config.messageStatsEnabled && recorder.isGroupAllowed(gid, config) &&
    !config.messageStatsExcludeGroups.includes(gid);
  function groups() {
    const result = [];
    if (!recorder.store || recorder.phase !== '就绪') return result;
    const online = bot.gl || new Map();
    const now = Math.floor(Date.now() / 1000);
    for (const { group_id } of recorder.store.knownHistoryGroups()) {
      if (!canRetainText(config, group_id)) recorder.store.resetTextHistory(group_id);
      if (!online.has(group_id)) recorder.store.observeGroup(group_id, permitted(group_id), now);
    }
    for (const [id, entry] of online) {
      const gid = Number(id);
      if (!Number.isSafeInteger(gid) || gid <= 0) continue;
      const enabled = permitted(gid);
      const resume = recorder.store.observeGroup(gid, enabled, Math.floor(Date.now() / 1000));
      if (enabled && entry.bot_id) result.push({ gid, self: String(entry.bot_id), resume, errors: 0, pages: 0 });
    }
    return result;
  }
  function observe() {
    try { groups(); } catch (err) { recorder.log('发言补录采集范围更新失败', err); }
  }
  /** 持久化队列：已有顺序不因重启重置，新群追加到末尾。 */
  function orderedQueue(available) {
    const ids = available.map(state => state.gid);
    const queue = recorder.store.autoQueue();
    const missing = ids.filter(gid => !queue.includes(gid));
    if (missing.length) {
      const next = queue.concat(missing);
      recorder.store.saveAutoQueue(next);
      return next;
    }
    return queue;
  }
  function moveToEnd(gid) {
    const queue = recorder.store.autoQueue().filter(id => id !== gid);
    queue.push(gid);
    recorder.store.saveAutoQueue(queue);
  }
  const recentMode = () => config.messageStatsBackfill === 'recent';
  const autoMode = () => config.messageStatsBackfill === 'on' || recentMode();
  async function round() {
    if (stopped || !booted || active || !autoMode() || isCooling()) return;
    const dayKey = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10).replaceAll('-', '');
    const budgetKey = 'auto_pages:' + dayKey;
    let dailyUsed = Number(recorder.store?.maintenance(budgetKey)) || 0;
    if (dailyUsed >= AUTO_DAILY_PAGES) {
      if (!budgetWarnedKey || budgetWarnedKey !== dayKey) {
        budgetWarnedKey = dayKey;
        recorder.info('自动发言补录今日已达上限 ' + AUTO_DAILY_PAGES + ' 页，明天再继续');
      }
      return;
    }
    if (isBackfillRunning()) { recorder.info('自动发言补录跳过：已有补录任务'); return; }
    active = true;
    try {
      initHistoryGuard(recorder.store);
      startRound();
      const deadline = Date.now() + ROUND_BUDGET_MS;
      const seen = new Set();
      let handled = 0, busy = false, skippedBusy = 0;
      while (!stopped && !isCooling() && autoMode() && Date.now() < deadline && dailyUsed < AUTO_DAILY_PAGES) {
        const available = groups().filter(state => permitted(state.gid) && !isBlocked(state.gid));
        if (!available.length) break;
        const byId = new Map(available.map(state => [state.gid, state]));
        const queue = orderedQueue(available);
        const gid = queue.find(id => byId.has(id) && !seen.has(id));
        if (gid === undefined) break;
        const state = byId.get(gid);
        seen.add(gid);
        const { self, resume } = state;
        const nowSec = Math.floor(Date.now() / 1000);
        const recent = recentMode();
        // 近期小空洞模式：先便宜地判一下这个群有没有符合条件的洞，没有就跳过，避免无谓请求
        if (recent) {
          const quick = gapsFor(nowSec - RECENT_WINDOW_SEC, nowSec, coverageRows(recorder.store, gid, 'metrics', nowSec));
          if (!quick.length) continue;
        }
        const configuredAutoDays = Number(config.messageStatsAutoBackfillDays);
        const fallbackDays = Number(config.messageStatsBackfillDays);
        const targetDays = configuredAutoDays > 0 ? configuredAutoDays :
          (fallbackDays > 0 ? fallbackDays : config.messageStatsRetentionDays);
        const days = recent ? 1 : Math.min(targetDays, config.messageStatsRetentionDays);
        const group = bot[self]?.pickGroup(gid) ?? bot.pickGroup(gid);
        recorder.info('自动发言补录开始：群 ' + getGroupName(gid) + '(' + gid + ')' +
          (recent ? '，近期空洞（最近 3 天）' : '，回溯 ' + days + ' 天，固定在当前群连续翻页'));
        try {
          if (!group) throw new Error('协议端未返回群对象');
          const gapSince = nowSec - RECENT_WINDOW_SEC;
          await backfillCoverage(recorder, group, gid, self, days, pause,
            { maxPages: recent ? 10 : 200,
              minFrom: recent ? Math.max(Number(resume) || 0, gapSince) : resume,
              sessionMinutes: recent ? 10 : 20,
              gapSince: recent ? gapSince : 0,
              // 小页模式：大页会让 NapCat 逐条解析媒体，上千条一页可能把 WS 卡断
              pageSize: recent ? 100 : 0,
              maxGaps: recent ? 20 : 0,
              onPage: () => { dailyUsed++; if (dailyUsed % 5 === 0) recorder.store.setMaintenance(budgetKey, dailyUsed); },
              alive: () => { const ws = bot[self]?.ws; return !ws || ws.readyState === 1; } });
        } catch (err) {
          if (err?.code === 'BACKFILL_BUSY') {
            recorder.info('群 ' + getGroupName(gid) + '(' + gid + ') 自动补录暂停：已有补录任务，结束本轮');
            busy = true;
            skippedBusy++;
          } else {
            recorder.log('群 ' + getGroupName(gid) + '(' + gid + ')' + ' 自动补录未完成：' + err.message);
            if (err?.code !== 'BACKFILL_COOLDOWN' && err?.code !== 'BACKFILL_QUARANTINE') failGroup(gid);
            if (err?.code === 'BACKFILL_COOLDOWN' || isCooling()) {
              recorder.log('补录已进入冷却，本轮停止');
            }
          }
        } finally {
          if (!busy) { moveToEnd(gid); handled++; }
        }
        if (busy) break;
        if (Date.now() < deadline && !isCooling() && autoMode()) {
          await pause(historyDelay());
        }
      }
      if (dailyUsed) recorder.store.setMaintenance(budgetKey, dailyUsed);
      recorder.info('自动发言补录本轮结束，处理 ' + handled + ' 个群' +
        (skippedBusy ? '，busy 跳过 ' + skippedBusy + ' 个群' : ''));
    } catch (err) { recorder.log('自动发言补录中断', err); }
    finally { active = false; }
  }
  // 两个固定节奏：full 每 30 分钟，recent 每 10 分钟；各自按当前档位判断是否真的跑
  const fullTimer = setInterval(() => { if (config.messageStatsBackfill === 'on') void round(); }, 30 * 60000);
  const recentTimer = setInterval(() => { if (recentMode()) void round(); }, 10 * 60000);
  if (fullTimer.unref) fullTimer.unref();
  if (recentTimer.unref) recentTimer.unref();
  const boot = setTimeout(() => { booted = true; observe(); void round(); }, 120_000);
  if (boot.unref) boot.unref();
  const changed = () => { observe(); void round(); };
  bot.on('connect', round);
  bot.on('kh.messageStatsConfigChanged', changed);
  return () => {
    stopped = true;
    clearTimeout(boot); clearInterval(fullTimer); clearInterval(recentTimer);
    bot.off('connect', round); bot.off('kh.messageStatsConfigChanged', changed);
  };
}

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 20:40:36
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 22:07:01
 * @FilePath: /kh-plugin/services/message-stats/history-scheduler.js
 * @Description: 发言补录采集范围更新
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { setTimeout as delay } from 'node:timers/promises';
import { canRetainText } from './event.js';
import { backfillCoverage, isBackfillRunning } from './backfill.js';
import { getGroupName } from '../../utils/group-name.js';
import { initHistoryGuard, startRound, isCooling, isBlocked, historyDelay, fail as failGroup } from './history-guard.js';

const ROUND_BUDGET_MS = 20 * 60000;

export function scheduleBackfill(bot, recorder, pause = delay) {
  let active = false, stopped = false, booted = false;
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
  async function round() {
    if (stopped || !booted || active || config.messageStatsBackfill !== 'on' || isCooling()) return;
    if (isBackfillRunning()) { recorder.info('自动发言补录跳过：已有补录任务'); return; }
    active = true;
    try {
      initHistoryGuard(recorder.store);
      startRound();
      const deadline = Date.now() + ROUND_BUDGET_MS;
      const seen = new Set();
      let handled = 0, busy = false, skippedBusy = 0;
      while (!stopped && !isCooling() && config.messageStatsBackfill === 'on' && Date.now() < deadline) {
        const available = groups().filter(state => permitted(state.gid) && !isBlocked(state.gid));
        if (!available.length) break;
        const byId = new Map(available.map(state => [state.gid, state]));
        const queue = orderedQueue(available);
        const gid = queue.find(id => byId.has(id) && !seen.has(id));
        if (gid === undefined) break;
        const state = byId.get(gid);
        seen.add(gid);
        const { self, resume } = state;
        const configuredAutoDays = Number(config.messageStatsAutoBackfillDays);
        const fallbackDays = Number(config.messageStatsBackfillDays);
        const targetDays = configuredAutoDays > 0 ? configuredAutoDays :
          (fallbackDays > 0 ? fallbackDays : config.messageStatsRetentionDays);
        const days = Math.min(targetDays, config.messageStatsRetentionDays);
        const group = bot[self]?.pickGroup(gid) ?? bot.pickGroup(gid);
        recorder.info('自动发言补录开始：群 ' + getGroupName(gid) + '(' + gid + ')，回溯 ' + days +
          ' 天，固定在当前群连续翻页');
        try {
          if (!group) throw new Error('协议端未返回群对象');
          await backfillCoverage(recorder, group, gid, self, days, pause,
            { maxPages: 200, minFrom: resume, sessionMinutes: 20,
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
        if (Date.now() < deadline && !isCooling() && config.messageStatsBackfill === 'on') {
          await pause(historyDelay());
        }
      }
      recorder.info('自动发言补录本轮结束，处理 ' + handled + ' 个群' +
        (skippedBusy ? '，busy 跳过 ' + skippedBusy + ' 个群' : ''));
    } catch (err) { recorder.log('自动发言补录中断', err); }
    finally { active = false; }
  }
  const boot = setTimeout(() => { booted = true; observe(); void round(); }, 120_000).unref();
  const timer = setInterval(round, 1800000).unref();
  const changed = () => { observe(); void round(); };
  bot.on('connect', round);
  bot.on('kh.messageStatsConfigChanged', changed);
  return () => {
    stopped = true;
    clearTimeout(boot); clearInterval(timer);
    bot.off('connect', round); bot.off('kh.messageStatsConfigChanged', changed);
  };
}

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 20:40:36
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-01 22:05:47
 * @FilePath: /kh-plugin/services/message-stats/history-scheduler.js
 * @Description: 发言补录采集范围更新
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { setTimeout as delay } from 'node:timers/promises';
import { canRetainText } from './event.js';
import { backfillGroup } from './backfill.js';
import { getGroupName } from '../../utils/group-name.js';
import { initHistoryGuard, startRound, isCooling, isBlocked, historyDelay } from './history-guard.js';

export function scheduleBackfill(bot, recorder, pause = delay) {
  let active = false, stopped = false, booted = false, offset = 0;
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
  async function round() {
    if (stopped || !booted || active || config.messageStatsBackfill !== 'on' || isCooling()) return;
    active = true;
    try {
      initHistoryGuard(recorder.store);
      startRound();
      const list = groups();
      if (!list.length) return;
      const start = offset++ % list.length;
      const queue = list.slice(start).concat(list.slice(0, start));
      const deadline = Date.now() + 20 * 60000;
      let pages = 0;
      recorder.info('自动发言补录开始，群数 ' + queue.length);
      while (queue.length && !stopped && Date.now() < deadline && config.messageStatsBackfill === 'on') {
        const state = queue.shift();
        const { gid, self, resume } = state;
        if (!permitted(gid) || isBlocked(gid) ||
          recorder.store.observeGroup(gid, true, Math.floor(Date.now() / 1000)) !== resume) continue;
        const deep = recorder.store.historyProgress(gid, self, canRetainText(config, gid) ? -3 : -2);
        const kind = deep?.seq === null ? -1 : -2;
        try {
          const days = Math.min(config.messageStatsBackfillDays || Infinity, config.messageStatsRetentionDays);
          recorder.store.updateHistoryDepth(gid, days, config.messageStatsRetentionDays);
          const gap = recorder.store.historyProgress(gid, self, -1);
          const since = kind === -1 ? (gap?.upper_at ?? deep?.upper_at ?? Math.floor(Date.now() / 1000)) - 300 : undefined;
          const group = bot[self]?.pickGroup(gid) ?? bot.pickGroup(gid);
          const done = await backfillGroup(recorder, group, gid, self, days, pause,
            { kind, since, resume, page: state.pages + 1 });
          if (done) state[kind === -2 ? 'deep' : 'gap'] = true;
          state.errors = 0;
        } catch (err) {
          state.errors++;
          recorder.log('群 ' + getGroupName(gid) + '(' + gid + ')' + ' 自动补录未完成：' + err.message);
          if (err?.code === 'BACKFILL_COOLDOWN' || isCooling()) {
            recorder.log('补录已进入冷却，本轮停止');
            break;
          }
        }
        pages++;
        state.pages++;
        await pause(historyDelay());
      }
      recorder.info('自动发言补录本轮结束，调度页次 ' + pages);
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

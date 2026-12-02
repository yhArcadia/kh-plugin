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
import { backfillCoverage } from './backfill.js';
import { getGroupName } from '../../utils/group-name.js';
import { initHistoryGuard, startRound, isCooling, isBlocked, fail as failGroup } from './history-guard.js';

export function scheduleBackfill(bot, recorder, pause = delay) {
  let active = false, stopped = false, booted = false, offset = 0, current = null;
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
      const available = groups().filter(state => permitted(state.gid) && !isBlocked(state.gid));
      if (!available.length) return;
      let state = current && available.find(item => item.gid === current.gid && item.self === current.self);
      if (!state) {
        state = available[offset++ % available.length];
        current = state;
      }
      const { gid, self, resume } = state;
      const configuredAutoDays = Number(config.messageStatsAutoBackfillDays);
      const fallbackDays = Number(config.messageStatsBackfillDays);
      const targetDays = configuredAutoDays > 0 ? configuredAutoDays :
        (fallbackDays > 0 ? fallbackDays : config.messageStatsRetentionDays);
      const days = Math.min(targetDays, config.messageStatsRetentionDays);
      const group = bot[self]?.pickGroup(gid) ?? bot.pickGroup(gid);
      recorder.info('自动发言补录开始：群 ' + getGroupName(gid) + '(' + gid + ')，回溯 ' + days +
        ' 天，固定在当前群连续翻页');
      try {
        const result = await backfillCoverage(recorder, group, gid, self, days, pause,
          { maxPages: 200, minFrom: resume });
        const done = result.includes('全部覆盖') || result.includes('目标范围已补齐') ||
          !result.includes('仍有未覆盖区间');
        if (done) current = null;
      } catch (err) {
        recorder.log('群 ' + getGroupName(gid) + '(' + gid + ')' + ' 自动补录未完成：' + err.message);
        if (err?.code !== 'BACKFILL_COOLDOWN' && err?.code !== 'BACKFILL_QUARANTINE') failGroup(gid);
        if (isBlocked(gid)) current = null;
        if (err?.code === 'BACKFILL_COOLDOWN' || isCooling()) {
          recorder.log('补录已进入冷却，本轮停止');
        }
      }
      recorder.info('自动发言补录本轮结束，当前群 ' + gid);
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

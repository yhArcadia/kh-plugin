/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-02 17:25:20
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-02 17:39:42
 * @FilePath: /kh-plugin/services/message-stats/live.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { canRetainText } from './event.js';

export async function probeGroups(bot, timeout = 5000) {
  if (typeof bot?.sendApi !== 'function') throw new Error('协议端不支持 get_group_list 探测');
  let timer;
  try {
    const result = await Promise.race([
      bot.sendApi('get_group_list', {}),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('协议探测超时')), timeout).unref(); })
    ]);
    if (!result || (result.status && result.status !== 'ok') || !Array.isArray(result.data)) {
      throw new Error('协议探测失败' + (result?.message ? '：' + result.message : ''));
    }
    return new Set(result.data.map(row => Number(row.group_id)).filter(id => Number.isSafeInteger(id) && id > 0));
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function startLiveCoverage(bot, recorder, options = {}) {
  const interval = options.interval ?? 30_000;
  const timeout = options.timeout ?? 5_000;
  const self = String(Array.isArray(bot?.uin) ? bot.uin[0] : bot?.uin ?? 'live');
  const probe = options.probe ?? (() => probeGroups(bot, timeout));
  let stopped = false, timer = null, running = false, warned = false, initialized = false;

  const eligible = gid => {
    const config = recorder.config;
    return config.messageStatsEnabled && recorder.isGroupAllowed(gid, config) &&
      !config.messageStatsExcludeGroups.includes(gid);
  };

  const originalFail = typeof recorder?.fail === 'function' ? recorder.fail.bind(recorder) : null;
  const originalRecord = typeof recorder?.record === 'function' ? recorder.record.bind(recorder) : null;
  const failed = err => { closeAll(true); return originalFail?.(err); };
  if (originalFail) recorder.fail = failed;
  if (originalRecord) recorder.record = event => {
    const result = originalRecord(event);
    if (recorder.overflow) closeAll(true);
    return result;
  };

  function closeAll(atCommit = false) {
    try {
      for (const row of recorder.store?.liveSessions?.() ?? []) {
        const commit = recorder.lastCommit ? Math.floor(recorder.lastCommit / 1000) : row.started_at;
        const end = atCommit ? Math.min(row.last_safe_at, commit) : row.last_safe_at;
        recorder.store.closeLive(row, end);
      }
    } catch { }
  }

  async function tick() {
    if (stopped || running) return;
    if (timer) { clearTimeout(timer); timer = null; }
    running = true;
    try {
      if (!recorder || recorder.closed || recorder.phase !== '就绪' || recorder.overflow || !recorder.store) {
        closeAll(true);
        return;
      }
      if (!initialized) { recorder.store.reconcileLive(); initialized = true; }
      const now = Math.floor(Date.now() / 1000);
      let online;
      try {
        online = await probe();
      } catch (err) {
        closeAll(true);
        if (!warned) {
          warned = true;
          recorder.log('发言统计实时覆盖探针失败，暂停标记覆盖：' + err.message);
        }
        return;
      }
      warned = false;
      for (const row of recorder.store.liveSessions()) {
        const keep = online.has(Number(row.group_id)) && eligible(Number(row.group_id)) &&
          (row.kind === 'metrics' || canRetainText(recorder.config, Number(row.group_id)));
        if (!keep) recorder.store.closeLive(row, row.last_safe_at);
      }
      for (const gid of online) {
        if (!eligible(gid)) continue;
        recorder.store.openLive(gid, 'metrics', self, now);
        recorder.store.heartbeatLive(gid, 'metrics', self, now);
        if (canRetainText(recorder.config, gid)) {
          recorder.store.openLive(gid, 'text', self, now);
          recorder.store.heartbeatLive(gid, 'text', self, now);
        }
      }
    } finally {
      running = false;
      if (!stopped) timer = setTimeout(tick, interval).unref();
    }
  }

  const connect = () => { void tick(); };
  const disconnect = () => { closeAll(true); };
  const changed = () => { void tick(); };
  bot.on('connect', connect);
  bot.on('disconnect', disconnect);
  bot.on('offline', disconnect);
  bot.on('kh.messageStatsConfigChanged', changed);
  timer = setTimeout(tick, 1000).unref();

  return () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    if (originalFail && recorder.fail === failed) recorder.fail = originalFail;
    if (originalRecord && recorder.record) recorder.record = originalRecord;
    bot.off('connect', connect);
    bot.off('disconnect', disconnect);
    bot.off('offline', disconnect);
    bot.off('kh.messageStatsConfigChanged', changed);
    closeAll(true);
  };
}

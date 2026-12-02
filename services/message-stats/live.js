/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-02 17:25:20
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-02 19:25:14
 * @FilePath: /kh-plugin/services/message-stats/live.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { canRetainText } from './event.js';

export class ProbeNotReadyError extends Error {
  constructor(message = '协议端尚未连接') {
    super(message);
    this.name = 'ProbeNotReadyError';
    this.code = 'PROBE_NOT_READY';
  }
}

export class ProbeUnsupportedError extends Error {
  constructor(message = '协议端不支持 get_group_list 探测') {
    super(message);
    this.name = 'ProbeUnsupportedError';
    this.code = 'PROBE_UNSUPPORTED';
  }
}

export async function probeGroups(bot, timeout = 5000) {
  if (!Array.isArray(bot?.uin) || bot.uin.length === 0) throw new ProbeNotReadyError();
  if (typeof bot.sendApi !== 'function') throw new ProbeUnsupportedError();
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
  // 每 60 秒只做一次内存检查；只有“长时间没有收到任何消息”或“30 分钟没探针”才发请求。
  const checkInterval = options.interval ?? 60_000;
  const idleProbeMs = options.idleProbeMs ?? 5 * 60_000;
  const maxProbeMs = options.maxProbeMs ?? 30 * 60_000;
  const timeout = options.timeout ?? 5_000;
  const retryNotReadyMs = options.retryNotReadyMs ?? 3_000;
  const selfId = () => {
    const uin = Array.isArray(bot?.uin) ? bot.uin[0] : bot?.uin;
    return uin === undefined || uin === null || String(uin) === '' ? 'live' : String(uin);
  };
  const probe = options.probe ?? (() => probeGroups(bot, timeout));
  const hasAccount = Array.isArray(bot?.uin) ? bot.uin.length > 0 : Boolean(bot?.uin);
  let stopped = false, timer = null, running = false, warned = false, initialized = false;
  let lastEventAt = 0, lastProbeAt = 0, nextProbeAt = 0;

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

  function heartbeatAll(now) {
    try {
      for (const row of recorder.store.liveSessions()) {
        recorder.store.heartbeatLive(row.group_id, row.kind, row.self_id, now);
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
      const now = Date.now();
      const nowSeconds = Math.floor(now / 1000);
      const live = recorder.store.liveSessions();
      const idle = !lastEventAt || now - lastEventAt >= idleProbeMs;
      const forced = !lastProbeAt || now - lastProbeAt >= maxProbeMs || !live.length;
      if (now < nextProbeAt) return;
      if (!idle && !forced) {
        heartbeatAll(nowSeconds);
        return;
      }
      let online;
      try {
        online = await probe();
      } catch (err) {
        closeAll(true);
        if (err?.code === 'PROBE_NOT_READY') {
          // 协议端还没就绪：静默短重试，不发 WARN、不进入 5 分钟退避。
          nextProbeAt = Date.now() + retryNotReadyMs;
          return;
        }
        nextProbeAt = Date.now() + idleProbeMs;
        if (!warned) {
          warned = true;
          recorder.log('发言统计实时覆盖探针失败，暂停标记覆盖：' + err.message);
        }
        return;
      }
      warned = false;
      lastProbeAt = Date.now();
      nextProbeAt = lastProbeAt + idleProbeMs;
      for (const row of recorder.store.liveSessions()) {
        const keep = online.has(Number(row.group_id)) && eligible(Number(row.group_id)) &&
          (row.kind === 'metrics' || canRetainText(recorder.config, Number(row.group_id)));
        if (!keep) recorder.store.closeLive(row, row.last_safe_at);
      }
      for (const gid of online) {
        if (!eligible(gid)) continue;
        const self = selfId();
        recorder.store.openLive(gid, 'metrics', self, nowSeconds);
        recorder.store.heartbeatLive(gid, 'metrics', self, nowSeconds);
        if (canRetainText(recorder.config, gid)) {
          recorder.store.openLive(gid, 'text', self, nowSeconds);
          recorder.store.heartbeatLive(gid, 'text', self, nowSeconds);
        }
      }
    } finally {
      running = false;
      if (!stopped) {
        const wait = nextProbeAt > Date.now() ? Math.min(checkInterval, Math.max(1000, nextProbeAt - Date.now())) : checkInterval;
        timer = setTimeout(tick, wait).unref();
      }
    }
  }

  const onMessage = event => {
    if (stopped || !recorder?.store || recorder.closed || recorder.phase !== '就绪') return;
    // 收到群聊或私聊消息都证明协议当前在线；只更新内存时间，不为每条消息写库。
    lastEventAt = Date.now();
    nextProbeAt = 0;
  };
  const connect = () => { lastEventAt = 0; nextProbeAt = 0; void tick(); };
  const disconnect = () => { lastEventAt = 0; nextProbeAt = 0; closeAll(true); };
  const changed = () => { void tick(); };
  bot.on('message.group', onMessage);
  bot.on('message.private', onMessage);
  bot.on('connect', connect);
  bot.on('disconnect', disconnect);
  bot.on('offline', disconnect);
  bot.on('kh.messageStatsConfigChanged', changed);
  // 协议端还没就绪时不在固定 5 秒后抢跑；等 connect 事件，已就绪才做首次探针。
  if (hasAccount && typeof bot?.sendApi === 'function') {
    timer = setTimeout(tick, options.initialDelay ?? 1000).unref();
  }

  return () => {
    if (stopped) return;
    stopped = true;
    if (timer) clearTimeout(timer);
    if (originalFail && recorder.fail === failed) recorder.fail = originalFail;
    if (originalRecord && recorder.record) recorder.record = originalRecord;
    bot.off('message.group', onMessage);
    bot.off('message.private', onMessage);
    bot.off('connect', connect);
    bot.off('disconnect', disconnect);
    bot.off('offline', disconnect);
    bot.off('kh.messageStatsConfigChanged', changed);
    closeAll(true);
  };
}

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 19:22:03
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 21:45:57
 * @FilePath: /kh-plugin/services/message-stats/listener.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { scheduleBackfill } from './history-scheduler.js';
import { canRetainText } from './event.js';
import { MessageRecorder } from './recorder.js';
import { Worker } from 'node:worker_threads';

const key = Symbol.for('kh-plugin.message-stats.listener');

export function currentRecorder() { return globalThis[key]; }

export function readStats(filename, query, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./summary-worker.js', import.meta.url), { workerData: { filename, query } });
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { void worker.terminate(); } catch { }
      fn(value);
    };
    const timer = timeoutMs > 0
      ? setTimeout(() => finish(reject, new Error('统计读取超时')), timeoutMs).unref()
      : null;
    worker.once('message', value => finish(resolve, value));
    worker.once('error', err => finish(reject, err));
    worker.once('exit', code => finish(reject, new Error('统计读取线程退出：' + code)));
  });
}

let pendingSummary;
export async function messageStatsStatus(gid) {
  const recorder = globalThis[key];
  if (!recorder) return '发言统计：监听尚未注册';
  const lines = [recorder.status()];
  const online = globalThis.Bot?.gl;
  if (online instanceof Map) {
    const eligible = [...online.keys()].map(Number).filter(id => Number.isSafeInteger(id) && id > 0 &&
      recorder.config.messageStatsEnabled && recorder.isGroupAllowed(id, recorder.config) &&
      !recorder.config.messageStatsExcludeGroups.includes(id));
    lines.push('当前在线采集范围：' + eligible.length + ' 个群');
  }
  if (gid) {
    const { config, isGroupAllowed } = recorder;
    const allowed = config.messageStatsEnabled && isGroupAllowed(gid, config) &&
      !config.messageStatsExcludeGroups.includes(Number(gid));
    lines.push('本群采集配置：' + (allowed ? '开启' : '关闭') + ' · 正文' +
      (allowed && canRetainText(config, Number(gid)) ? '开启' : '关闭'));
  }
  if (recorder.phase === '就绪') {
    try {
      const history = recorder.store.historyStatus(gid ? Number(gid) : null);
      lines.push('历史补录：' + (recorder.config.messageStatsBackfill || 'manual') + ' · 未完成任务 ' + history.partial + ' · 已完成的自动任务 ' + history.completed);
      if (gid && history.covered) lines.push('近期缺口已确认至：' + new Date(history.covered * 1000).toLocaleString('zh-CN'));
      pendingSummary ??= readStats(recorder.filename).finally(() => { pendingSummary = null; });
      const { total, recent, earliest, size, wal, texts } = await pendingSummary;
      lines.push('库内 ' + total + ' 条 · 近 7 天 ' + recent + ' 条 · 正文 ' + texts + ' 条',
        '主库 ' + (size / 1048576).toFixed(2) + ' MiB · WAL ' + (wal / 1048576).toFixed(2) + ' MiB');
      if (earliest != null) lines.push('最早记录：' + new Date(earliest * 1000).toLocaleString('zh-CN'));
    } catch (err) {
      recorder.log('发言统计库概况读取失败', err);
      lines.push('暂时无法读取库内条数');
    }
  }
  return lines.join('\n');
}

export function registerMessageStats(bot, options) {
  if (globalThis[key]) return globalThis[key];
  const recorder = new MessageRecorder(options);
  globalThis[key] = recorder;
  const start = () => { void recorder.start(); };
  const seenBot = new Map();
  const warned = new Set();
  const record = event => {
    try {
      if (!recorder.record(event)) return;
      const gid = String(event.group_id);
      const self = String(event.self_id);
      const previous = seenBot.get(gid);
      if (previous && previous !== self && !warned.has(gid)) {
        warned.add(gid);
        options.log('群 ' + gid + ' 已从不同账号收到消息，请核对重复统计风险');
      }
      seenBot.set(gid, self);
    }
    catch (err) { options.log('发言事件格式异常，已跳过', err); }
  };
  bot.on('kh.messageStatsConfigChanged', () => {
    if (recorder.phase === '就绪' && !recorder.closed) {
      clearTimeout(recorder.cleanupTimer);
      recorder.clean();
    }
  });
  bot.on('message.group', record);
  bot.on('notice.group.recall', event => recorder.recall(event));
  if (bot.stat?.online === 2) start();
  else bot.once('online', start);

  const stopHistory = scheduleBackfill(bot, recorder);
  const close = () => { stopHistory(); recorder.close(); };
  process.once('exit', close);
  if (process.listenerCount('SIGINT') === 0) {
    process.once('SIGINT', () => {
      close();
      // 若其他模块后来注册了处理器，让它们完成宿主的退出流程。
      if (process.listenerCount('SIGINT') === 0) process.exit(130);
    });
  }
  return recorder;
}

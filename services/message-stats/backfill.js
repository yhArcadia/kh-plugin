/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 20:40:36
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 20:46:16
 * @FilePath: /kh-plugin/services/message-stats/backfill.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { setTimeout as wait } from 'node:timers/promises';
import { canRetainText, normalizeGroupMessage } from './event.js';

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
      now - config.messageStatsRetentionDays * 86400, task?.resume ?? 0);
    let seq = saved?.seq == null ? 0 : Number(saved.seq);
    let inserted = 0, skipped = 0, textsWritten = 0;
    if (!task || !pending) recorder.info('发言补录开始：群 ' + gid + '，回溯 ' + days + ' 天，游标 ' + seq);
    const deadline = Date.now() + 20 * 60000;
    for (let page = 1; page <= (task ? 1 : 200) && Date.now() < deadline; page++) {
      if (!allowed()) throw new Error('采集状态已改变');
      const history = await group.getChatHistory(seq || undefined, 100, true);
      if (Boolean(canRetainText(config, Number(gid))) !== Boolean(retainText)) throw new Error('正文采集设置已改变，请按新设置继续补录');
      if (!Array.isArray(history)) throw new Error('历史接口未返回消息列表');
      if (!allowed()) throw new Error('采集状态已改变');
      if (task && recorder.store.observeGroup(Number(gid), true, Math.floor(Date.now() / 1000)) !== task.resume) throw new Error('本群采集范围已改变');
      const rows = [];
      let oldest = Infinity, next = Infinity;
      for (const item of history) {
        if (item.group_id != null && Number(item.group_id) !== Number(gid)) throw new Error('历史接口返回了其他群的数据');
        next = Math.min(next, sequence(item.message_seq));
        const time = Number(item.time);
        if (!Number.isSafeInteger(time) || time <= 0) throw new Error('历史页含无效时间');
        oldest = Math.min(oldest, time);
        if (time < lower || time > upper) continue;
        const row = normalizeGroupMessage({ ...item, group_id: gid, self_id: self, message_type: 'group' },
          config, recorder.isGroupAllowed);
        if (row?.message_id != null) rows.push(row);
        else if (row) skipped++;
      }
      const reachedFirst = next === 1;
      if (history.length === 1 && next === seq && seq > 1) next--;
      if (seq && history.length && next >= seq && next !== 1) throw new Error('历史游标未前进，已保留上一页断点');
      const done = history.length === 0 || oldest < lower || reachedFirst;
      const result = recorder.store.write(rows, config, { key, lower, upper, seq: done ? null : String(next), done, automatic: Boolean(task) });
      inserted += result.inserted;
      textsWritten += result.textsWritten;
      if (done || (task ? task.page : page) % 10 === 0) recorder.info('群 ' + gid + ' 发言补录第 ' + (task?.page ?? page) + ' 页，新增指标 ' + inserted + ' 条，写入正文 ' + textsWritten + ' 条');
      if (task) return done;
      if (done) return '本群可读取的历史已补至时间下界或接口末尾，本轮新增 ' + inserted + ' 条指标，写入正文 ' + textsWritten + ' 条，跳过无稳定 ID ' + skipped + ' 条';
      seq = next;
      await pause(400);
    }
    return '本轮新增 ' + inserted + ' 条指标，写入正文 ' + textsWritten + ' 条，补录未完成，再发相同指令可继续';
  } finally { running = false; }
}

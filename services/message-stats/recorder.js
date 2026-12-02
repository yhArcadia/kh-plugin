/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 19:22:03
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 20:23:27
 * @FilePath: /kh-plugin/services/message-stats/recorder.js
 * @Description: 消息统计
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import fs from 'node:fs';
import path from 'node:path';
import { normalizeGroupMessage } from './event.js';
import { openStore } from './store.js';

const BATCH = 500;
const LIMIT = 10000;
const LOW_SPACE = 500 * 1024 * 1024;

async function loadDriver() {
  try { return (await import('node:sqlite')).DatabaseSync; } catch { return null; }
}

function remainingBytes(dir) {
  const disk = fs.statfsSync(dir);
  return disk.bavail * disk.bsize;
}

export class MessageRecorder {
  constructor({ filename, config, isGroupAllowed, notify, log, info = () => { }, driver = loadDriver, diskSpace = remainingBytes }) {
    Object.assign(this, { filename, config, isGroupAllowed, notify, log, info, driver, diskSpace });
    this.dir = path.dirname(filename);
    this.queue = [];
    this.pendingRecalls = new Set();
    this.totals = { inserted: 0, duplicates: 0, missingId: 0, dropped: 0 };
    this.lastCommit = null;
    this.phase = '等待初始化';
    this.reason = '';
    this.closed = false;
    this.busy = false;
    this.busyLogged = false;
    this.busyTimer = null;
    this.purgeTimer = null;
    this.purgeTotal = 0;
    this.cleanupPending = false;
    this.cleanupPendingTimer = null;
  }

  start() {
    if (this.closed) return;
    if (!this.starting) this.starting = this.initialize();
    return this.starting;
  }

  async initialize() {
    try {
      this.info('发言统计初始化：采集' + (this.config.messageStatsEnabled ? '开启' : '关闭') +
        '，保留 ' + this.config.messageStatsRetentionDays + ' 天，数据库 ' + this.filename);
      this.DatabaseSync = await this.driver();
      if (this.closed) return;
      if (!this.DatabaseSync) {
        this.phase = '驱动不可用';
        this.reason = '发言统计需要支持 node:sqlite 的 Node（建议 22.13 或更高）';
        this.log(this.reason);
        this.totals.dropped += this.queue.length;
        this.queue.length = 0;
        return;
      }
      this.checkHealth();
      // 补做停机期间错过的清理，以后每天 05:00 再执行。
      this.clean();
      this.healthTimer = setInterval(() => this.checkHealth(), 6 * 3600_000).unref();
      let previousInserted = this.totals.inserted;
      let previousState = this.phase + '|' + this.reason + '|0|' + this.totals.dropped;
      this.reportTimer = setInterval(() => {
        const added = this.totals.inserted - previousInserted;
        previousInserted = this.totals.inserted;
        const state = this.phase + '|' + this.reason + '|' + (this.overflow ? '1' : '0') + '|' + this.totals.dropped;
        if (this.config.messageStatsEnabled && (added > 0 || state !== previousState)) {
          previousState = state;
          this.info('发言统计近 60 秒新增 ' + added + ' 条 | ' + this.status().replaceAll('\n', ' | '));
        }
      }, 60_000).unref();
    } catch (err) {
      this.fail(err);
    }
  }

  checkHealth() {
    if (this.closed || this.needsRepair || !this.DatabaseSync) return;
    try {
      if (!this.config.messageStatsEnabled && !fs.existsSync(this.filename)) {
        this.phase = '未建库';
        return;
      }
      fs.mkdirSync(this.dir, { recursive: true });
      if (this.diskSpace(this.dir) < LOW_SPACE) throw new Error('数据分区可用空间低于 500 MiB');
      if (!this.store) {
        this.store = openStore(this.DatabaseSync, this.filename);
        this.info('发言统计数据库已就绪');
      }
      // 即使没有积压，也用一个真实的短写事务验证写锁和提交路径。
      const recovered = this.phase === '已暂停';
      if (recovered) this.store.probeWrite();
      this.flushRecalls();
      this.phase = '就绪';
      this.flush();
      if (this.phase === '就绪') {
        this.reason = '';
        if (recovered) {
          this.info('发言统计已恢复');
          this.notify('发言统计已恢复');
        }
      }
      if (!this.sizeWarned && fs.statSync(this.filename).size > 2 * 1024 ** 3) {
        this.sizeWarned = true;
        this.notify('发言统计库已超过 2 GiB，请检查保留期和磁盘余量');
      }
    } catch (err) {
      this.fail(err);
    }
  }

  fail(err) {
    const first = !this.reason;
    this.phase = '已暂停';
    const primary = Number.isInteger(err.errcode) ? err.errcode & 255 : null;
    this.reason = (primary === 13 ? '磁盘已满：' : '') + err.message;
    if (first) {
      this.log('发言统计已暂停', err);
      this.notify('发言统计已暂停：' + this.reason + '；待提交 ' + this.queue.length + ' 条');
    }
    // 损坏或非数据库文件需要人工检查，保留原文件。
    this.needsRepair = primary === 11 || primary === 26 || err.code === 'STATS_SCHEMA';
    if (this.needsRepair || !this.DatabaseSync || this.closed) return;
    if (!this.retryTimer) this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.checkHealth();
    }, 60000).unref();
  }

  recall(event) {
    if (this.closed || this.phase === '驱动不可用' || !event?.group_id || event.message_id == null) return;
    if (!this.store && !this.queue.length && !fs.existsSync(this.filename)) return;
    const key = 'mid:' + event.group_id + ':' + event.message_id;
    for (const row of this.queue) if (row.dedupe_key === key) delete row.text;
    if (!this.config.messageStatsRetainText && !this.store && !fs.existsSync(this.filename)) return;
    this.pendingRecalls.add(key);
    if (!this.store) { this.start(); return; }
    try { this.flushRecalls(); } catch (err) { this.fail(err); }
  }

  flushRecalls() {
    for (const key of this.pendingRecalls) {
      this.store.forget(key);
      this.pendingRecalls.delete(key);
    }
  }

  record(event) {
    if (this.closed || this.phase === '驱动不可用') return;
    const row = normalizeGroupMessage(event, this.config, this.isGroupAllowed);
    if (!row) return;
    if (this.queue.length >= LIMIT || this.phase === '已暂停') {
      this.totals.dropped++;
      if (this.queue.length >= LIMIT && !this.overflow) {
        this.overflow = true;
        this.log('发言统计队列已满，新增消息将计入丢弃数');
      }
      return;
    }
    this.queue.push(row);
    this.start();
    if (this.phase === '未建库') this.checkHealth();
    if (this.phase === '就绪') this.scheduleFlush(this.queue.length >= BATCH);
    return true;
  }

  scheduleFlush(immediate = false) {
    if (this.flushTimer && !immediate) return;
    if (this.flushTimer && this.fastFlush) return;
    clearTimeout(this.flushTimer);
    this.fastFlush = immediate;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, immediate ? 0 : 200).unref();
  }

  commitRows(rows) {
    const firstInsert = this.totals.inserted === 0;
    const result = this.store.write(rows, this.config);
    this.queue.splice(0, rows.length);
    this.busy = false;
    this.busyLogged = false;
    if (this.busyTimer) { clearTimeout(this.busyTimer); this.busyTimer = null; }
    this.overflow = false;
    for (const key of ['inserted', 'duplicates', 'missingId']) this.totals[key] += result[key];
    this.lastCommit = Date.now();
    if (firstInsert && result.inserted > 0) this.info('发言统计本次启动首次入库成功，本批新增 ' + result.inserted + ' 条');
  }

  retryBusy(err) {
    this.busy = true;
    if (!this.busyLogged) {
      this.busyLogged = true;
      this.log('发言统计数据库忙，保留队列稍后重试', err);
    }
    if (this.busyTimer || this.closed) return;
    this.busyTimer = setTimeout(() => {
      this.busyTimer = null;
      this.flush();
    }, 200).unref();
  }

  flush() {
    if (!this.queue.length || this.phase !== '就绪') return;
    const rows = this.queue.slice(0, BATCH);
    try {
      this.commitRows(rows);
    } catch (err) {
      const primary = Number.isInteger(err.errcode) ? err.errcode & 255 : 0;
      if (primary === 5 || primary === 6) return this.retryBusy(err);
      const invalidRow = error => [18, 19].includes(error.errcode & 255);
      if (!invalidRow(err)) return this.fail(err);
      // 整批已回滚，仅在数据约束失败时逐行定位，其他故障保留未提交队列。
      let rejected = 0;
      for (const row of rows) {
        try { this.commitRows([row]); }
        catch (rowError) {
          const rowPrimary = Number.isInteger(rowError.errcode) ? rowError.errcode & 255 : 0;
          if (rowPrimary === 5 || rowPrimary === 6) return this.retryBusy(rowError);
          if (!invalidRow(rowError)) return this.fail(rowError);
          this.queue.shift();
          this.totals.dropped++;
          rejected++;
        }
      }
      this.log('发言统计跳过未通过数据库约束的记录 ' + rejected + ' 条', err);
    }
    if (!this.closed && this.queue.length) this.scheduleFlush(true);
  }

  startCleanup() {
    if (this.closed || this.phase !== '就绪' || this.cleanupPending) return false;
    this.cleanupPending = true;
    clearTimeout(this.cleanupTimer);
    this.cleanupTimer = null;
    this.cleanupPendingTimer = setTimeout(() => {
      this.cleanupPending = false;
      this.cleanupPendingTimer = null;
      this.clean();
    }, 0).unref();
    return true;
  }

  scheduleCleanup() {
    const next = new Date();
    next.setHours(5, 0, 0, 0);
    if (next <= Date.now()) next.setDate(next.getDate() + 1);
    this.cleanupTimer = setTimeout(() => {
      this.checkHealth();
      this.clean();
    }, next.getTime() - Date.now()).unref();
  }

  clean() {
    try {
      if (this.phase === '就绪' && this.store && this.config.messageStatsRetentionDays > 0) {
        const now = Math.floor(Date.now() / 1000);
        const cutoff = now - this.config.messageStatsRetentionDays * 86400;
        const recallCutoff = now - Math.max(this.config.messageStatsTextRetentionDays || 90, 730) * 86400;
        const archiveCutoff = now - Math.max((this.config.messageStatsRetentionDays || 730) * 2, 1460) * 86400;
        if (this.store.catchUpRollups(this.config)) {
          this.cleanupTimer=setTimeout(()=>this.clean(),50).unref();
          return;
        }
        const deleted = this.store.prune(cutoff);
        this.cleanupDeleted = (this.cleanupDeleted || 0) + deleted;
        if (deleted === 5000 || this.store.pruneRecalls(recallCutoff) ||
          this.store.pruneText(now, this.config) || this.store.pruneArchived(archiveCutoff)) {
          this.cleanupTimer = setTimeout(() => this.clean(), 50).unref();
          return;
        }
        this.store.pruneCoverage(now, this.config);
        const removed = this.cleanupDeleted;
        this.cleanupDeleted = 0;
        if (removed) {
          const started = Date.now();
          try {
            const day = new Date(Date.now()+8*3600000).toISOString().slice(0,10);
            const result = this.store.compactAfterCleanup(removed,this.diskSpace(this.dir),day);
            this.info('发言统计清理 ' + removed + ' 条，剩余 ' + result.remaining + ' 条，' +
              (result.compacted ? '已整理数据库' : '跳过数据库整理') + '，整理检查用时 ' + (Date.now()-started) + ' ms');
          } catch (err) { this.log('统计库空间整理未完成',err); }
        }
        this.checkHealth();
      }
    } catch (err) {
      this.fail(err);
    }
    if (!this.closed) this.scheduleCleanup();
  }

  purgeText() {
    if (this.closed || this.phase !== '就绪' || !this.store) throw new Error('统计库未就绪');
    if (this.busy) throw new Error('数据库忙，请稍后再试');
    if (this.purgeTimer) return this.purgeTotal;
    while (this.phase === '就绪' && this.queue.length && !this.busy) this.flush();
    if (this.busy) throw new Error('数据库忙，请稍后再试');
    if (this.phase !== '就绪') throw new Error('写入暂停，请查看 #kh统计');
    this.purgeTotal = 0;
    const run = () => {
      if (this.closed) { this.purgeTimer = null; return; }
      try {
        const n = this.store.clearTexts(5000);
        this.purgeTotal += n;
        if (n === 5000) this.purgeTimer = setTimeout(run, 50).unref();
        else {
          this.purgeTimer = null;
          this.info('发言统计正文已清空，共删除 ' + this.purgeTotal + ' 条');
        }
      } catch (err) {
        this.purgeTimer = null;
        this.fail(err);
      }
    };
    run();
    return this.purgeTotal;
  }

  status() {
    const state = (this.config.messageStatsEnabled ? this.phase : '采集已关闭（' + this.phase + '）') +
      (this.busy ? ' · 数据库忙，等待重试' : '') + (this.purgeTimer ? ' · 正文清空中' : '');
    const { inserted, missingId, duplicates, dropped } = this.totals;
    const last = this.lastCommit ? new Date(this.lastCommit).toLocaleString('zh-CN') : '暂无';
    const reason = this.reason || this.config.messageStatsConfigError;
    return ['发言统计：' + state + (reason ? ' · ' + reason : ''),
    '本次进程已写 ' + inserted + ' 条（缺 ID ' + missingId + '），稳定 ID 重复 ' + duplicates +
    ' 条，待提交 ' + this.queue.length + ' 条，丢弃 ' + dropped + ' 条',
    '最后成功提交：' + last].join('\n');
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.healthTimer);
    clearInterval(this.reportTimer);
    for (const timer of [this.cleanupTimer, this.flushTimer, this.retryTimer, this.busyTimer, this.purgeTimer, this.cleanupPendingTimer]) clearTimeout(timer);
    while (this.phase === '就绪' && this.queue.length && !this.busy) this.flush();
    if (this.queue.length) this.log('发言统计退出时仍有 ' + this.queue.length + ' 条未提交');
    if (this.store && this.pendingRecalls.size) {
      try { this.flushRecalls(); } catch (err) { this.log('发言统计退出时仍有撤回删除待处理：' + this.pendingRecalls.size, err); }
    }
    try { this.store?.close(); } catch (err) { this.log('发言统计关闭失败', err); }
    this.info('发言统计停止采集 | ' + this.status().replaceAll('\n', ' | '));
  }
}

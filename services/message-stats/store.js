/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 19:22:03
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 23:03:48
 * @FilePath: /kh-plugin/services/message-stats/store.js
 * @Description: 消息统计数据库操作
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { openRollups } from './rollups.js';
import { canRetainText } from './event.js';
import { initialSchema, textSchema, mentionsSchema } from './schema.js';
import { countColumns } from './event.js';
import { notBotSql } from './bots.js';

const columns = ['dedupe_key', 'message_id', 'message_seq', 'group_id', 'user_id', 'self_id',
  'occurred_at', 'local_hour', 'local_date', 'local_month', 'primary_type', 'type_mask',
  'card_kind', 'segment_count', 'text_chars', ...countColumns, 'created_at'];

function snapshotStatement(db, table, keys, fields) {
  const names = [...keys, ...fields, 'first_seen_at', 'last_seen_at'];
  const updates = fields.map(name =>
    name + ' = CASE WHEN excluded.last_seen_at >= last_seen_at THEN COALESCE(excluded.' +
    name + ', ' + name + ') ELSE ' + name + ' END');
  updates.push('first_seen_at = MIN(first_seen_at, excluded.first_seen_at)',
    'last_seen_at = MAX(last_seen_at, excluded.last_seen_at)');
  return db.prepare('INSERT INTO ' + table + ' (' + names.join(', ') + ') VALUES (' +
    names.map(() => '?').join(', ') + ') ON CONFLICT (' + keys.join(', ') + ') DO UPDATE SET ' + updates.join(', '));
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    // FULL/IOERR 有时会由 SQLite 自行回滚。
    try { db.exec('ROLLBACK'); } catch { }
    throw err;
  }
}

export function openStore(DatabaseSync, filename) {
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON');
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (version > 5) throw Object.assign(new Error('统计库版本 ' + version + ' 高于当前版本 5'), { code: 'STATS_SCHEMA' });
    if (!version && db.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) {
      throw Object.assign(new Error('统计库包含未识别的旧表，请先核对文件'), { code: 'STATS_SCHEMA' });
    }
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
    db.exec(`CREATE TABLE IF NOT EXISTS recalled_messages (
      dedupe_key TEXT PRIMARY KEY, created_at INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`);
    if (version < 2) transaction(db, () => {
      if (!version) db.exec(initialSchema);
      db.exec(textSchema);
      db.exec('PRAGMA user_version=2');
    });
    if (version < 3) transaction(db, () => {
      const now = Math.floor(Date.now() / 1000);
      const recallCols = db.prepare('PRAGMA table_info(recalled_messages)').all();
      if (!recallCols.some(col => col.name === 'created_at')) {
        db.exec('ALTER TABLE recalled_messages ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0');
      }
      db.prepare('UPDATE recalled_messages SET created_at=? WHERE created_at=0').run(now);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='stats_archived_ids'").get()) {
        const archiveCols = db.prepare('PRAGMA table_info(stats_archived_ids)').all();
        if (!archiveCols.some(col => col.name === 'created_at')) {
          db.exec('ALTER TABLE stats_archived_ids ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0');
        }
        db.prepare('UPDATE stats_archived_ids SET created_at=? WHERE created_at=0').run(now);
        db.exec('CREATE INDEX IF NOT EXISTS idx_stats_archived_created ON stats_archived_ids(created_at)');
      }
      db.exec('PRAGMA user_version=3');
    });
    if (version < 4) transaction(db, () => {
      const messageCols = db.prepare('PRAGMA table_info(messages)').all();
      if (!messageCols.some(col => col.name === 'message_seq')) {
        db.exec('ALTER TABLE messages ADD COLUMN message_seq INTEGER');
      }
      db.exec(`CREATE TABLE IF NOT EXISTS stats_coverage (
        id INTEGER PRIMARY KEY,
        group_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        from_at INTEGER NOT NULL,
        to_at INTEGER NOT NULL,
        source TEXT NOT NULL DEFAULT 'backfill',
        updated_at INTEGER NOT NULL,
        CHECK (from_at < to_at)
      );
      CREATE INDEX IF NOT EXISTS idx_stats_coverage_lookup ON stats_coverage(group_id, kind, from_at, to_at);
      CREATE TABLE IF NOT EXISTS stats_live_session (
        group_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        self_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        last_safe_at INTEGER NOT NULL,
        PRIMARY KEY(group_id, kind, self_id)
      )`);
      db.exec('PRAGMA user_version=4');
    });
    if (version < 5) transaction(db, () => {
      db.exec(mentionsSchema);
      db.exec('PRAGMA user_version=5');
    });
    const insert = db.prepare('INSERT INTO messages (' + columns.join(', ') + ') VALUES (' +
      columns.map(() => '?').join(', ') + ') ON CONFLICT(dedupe_key) DO NOTHING');
    const group = snapshotStatement(db, 'groups', ['group_id'], ['group_name']);
    const user = snapshotStatement(db, 'users', ['user_id'], ['latest_nickname']);
    const member = snapshotStatement(db, 'group_members', ['group_id', 'user_id'],
      ['latest_nickname', 'latest_card', 'latest_title', 'latest_role']);
    const prune = db.prepare('DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE occurred_at < ? ORDER BY occurred_at,id LIMIT 5000)');
    const rememberRecall = db.prepare('INSERT INTO recalled_messages (dedupe_key, created_at) VALUES (?,?) ON CONFLICT DO NOTHING');
    const pruneRecall = db.prepare('DELETE FROM recalled_messages WHERE dedupe_key IN (SELECT dedupe_key FROM recalled_messages WHERE created_at < ? LIMIT 5000)');
    const existingMessage = db.prepare('SELECT id FROM messages WHERE dedupe_key=? AND user_id=? AND occurred_at=?');
    const dedupeUser = db.prepare('SELECT user_id FROM messages WHERE dedupe_key=?');
    const saveMention = db.prepare(`INSERT INTO message_mentions
      (message_row_id, group_id, user_id, kind, target_id, target_message_id, occurred_at, local_date, n)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(message_row_id, kind, target_id) DO NOTHING`);
    const saveText = db.prepare(`INSERT INTO message_texts
      SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM recalled_messages WHERE dedupe_key=?)
      ON CONFLICT(message_row_id) DO NOTHING`);
    const forgetText = db.prepare('DELETE FROM message_texts WHERE message_row_id=(SELECT id FROM messages WHERE dedupe_key=?)');
    const expireText = db.prepare('DELETE FROM message_texts WHERE message_row_id IN (SELECT message_row_id FROM message_texts WHERE occurred_at < ? ORDER BY occurred_at LIMIT 5000)');
    const trimMember = db.prepare(`DELETE FROM message_texts WHERE message_row_id IN (
      SELECT message_row_id FROM message_texts WHERE group_id=? AND user_id=?
      ORDER BY occurred_at DESC, message_row_id DESC LIMIT ? OFFSET ?)`);
    const nextMember = db.prepare(`SELECT group_id,user_id FROM message_texts WHERE (group_id,user_id) > (?,?)
      ORDER BY group_id,user_id LIMIT 1`);
    const clearText = db.prepare('DELETE FROM message_texts WHERE message_row_id IN (SELECT message_row_id FROM message_texts LIMIT ?)');
    const countText = db.prepare('SELECT count(*) n FROM message_texts');
    db.exec(`CREATE TABLE IF NOT EXISTS manual_backfill (
      group_id INTEGER NOT NULL, self_id TEXT NOT NULL, days INTEGER NOT NULL,
      lower_at INTEGER NOT NULL, upper_at INTEGER NOT NULL, seq TEXT,
      PRIMARY KEY(group_id,self_id,days))`);
    db.exec(`CREATE TABLE IF NOT EXISTS history_policy (
      group_id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL, resume_at INTEGER NOT NULL)`);
    db.exec('CREATE TABLE IF NOT EXISTS history_depth (group_id INTEGER PRIMARY KEY, days INTEGER NOT NULL)');
    const getDepth = db.prepare('SELECT days FROM history_depth WHERE group_id=?');
    const saveDepth = db.prepare('INSERT OR REPLACE INTO history_depth VALUES (?,?)');
    const policy = db.prepare('SELECT enabled,resume_at FROM history_policy WHERE group_id=?');
    const setPolicy = db.prepare('INSERT OR REPLACE INTO history_policy VALUES (?,?,?)');
    const clearAuto = db.prepare('DELETE FROM manual_backfill WHERE group_id=? AND days<0');
    const progress = db.prepare('SELECT lower_at,upper_at,seq FROM manual_backfill WHERE group_id=? AND self_id=? AND days=?');
    const checkpoint = db.prepare('INSERT OR REPLACE INTO manual_backfill VALUES (?,?,?,?,?,?)');
    const finish = db.prepare('DELETE FROM manual_backfill WHERE group_id=? AND self_id=? AND days=?');
    db.exec('CREATE TABLE IF NOT EXISTS stats_maintenance (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.exec(`CREATE TABLE IF NOT EXISTS history_floor (
      group_id INTEGER PRIMARY KEY, floor_at INTEGER NOT NULL, reason TEXT, updated_at INTEGER NOT NULL)`);
    db.exec(`CREATE TABLE IF NOT EXISTS gap_scan (
      group_id INTEGER NOT NULL, to_at INTEGER NOT NULL, anchor_seq INTEGER,
      updated_at INTEGER NOT NULL, PRIMARY KEY(group_id, to_at))`);
    db.exec(`CREATE TABLE IF NOT EXISTS auto_backfill_queue (
      group_id INTEGER PRIMARY KEY, position INTEGER NOT NULL)`);
    const autoQueueRows = db.prepare('SELECT group_id FROM auto_backfill_queue ORDER BY position');
    const clearAutoQueue = db.prepare('DELETE FROM auto_backfill_queue');
    const insertAutoQueue = db.prepare('INSERT INTO auto_backfill_queue (group_id, position) VALUES (?,?)');
    const getGapScan = db.prepare('SELECT anchor_seq,updated_at FROM gap_scan WHERE group_id=? AND to_at=?');
    const saveGapScan = db.prepare('INSERT OR REPLACE INTO gap_scan VALUES (?,?,?,?)');
    const clearGapScan = db.prepare('DELETE FROM gap_scan WHERE group_id=? AND to_at=?');
    const pruneGapScan = db.prepare(`DELETE FROM gap_scan WHERE group_id=? AND EXISTS (
      SELECT 1 FROM stats_coverage c WHERE c.group_id=gap_scan.group_id AND c.kind='metrics'
      AND c.from_at<gap_scan.to_at AND c.to_at>gap_scan.to_at)`);
    const getFloor = db.prepare('SELECT floor_at FROM history_floor WHERE group_id=?');
    const setFloor = db.prepare('INSERT OR REPLACE INTO history_floor VALUES (?,?,?,?)');
    const getMaintenance = db.prepare('SELECT value FROM stats_maintenance WHERE name=?');
    const setMaintenance = db.prepare('INSERT OR REPLACE INTO stats_maintenance VALUES (?,?)');
    const coverageRows = db.prepare('SELECT from_at,to_at FROM stats_coverage WHERE group_id=? AND kind=? ORDER BY from_at');
    const coverageDetailedRows = db.prepare('SELECT from_at,to_at,source FROM stats_coverage WHERE group_id=? AND kind=? ORDER BY from_at');
    const deleteCoverage = db.prepare('DELETE FROM stats_coverage WHERE kind=? AND to_at<=?');
    const trimCoverage = db.prepare('UPDATE stats_coverage SET from_at=? WHERE kind=? AND from_at<? AND to_at>?');
    const liveRows = db.prepare('SELECT group_id,kind,self_id,started_at,last_safe_at FROM stats_live_session');
    const openLive = db.prepare('INSERT OR IGNORE INTO stats_live_session VALUES (?,?,?,?,?)');
    const heartbeatLive = db.prepare('UPDATE stats_live_session SET last_safe_at=? WHERE group_id=? AND kind=? AND self_id=?');
    const deleteLive = db.prepare('DELETE FROM stats_live_session WHERE group_id=? AND kind=? AND self_id=?');
    const findAnchor = db.prepare(`SELECT message_seq FROM messages WHERE group_id=? AND occurred_at>=?
      AND message_seq IS NOT NULL ORDER BY occurred_at ASC LIMIT 1`);
    const findAnchors = db.prepare(`SELECT message_seq FROM messages WHERE group_id=? AND occurred_at>=?
      AND message_seq IS NOT NULL ORDER BY occurred_at ASC LIMIT ?`);
    const getAnchorTime = db.prepare('SELECT occurred_at FROM messages WHERE group_id=? AND message_seq=? LIMIT 1');
    const getLatestSeq = db.prepare(`SELECT message_seq FROM messages WHERE group_id=? AND message_seq IS NOT NULL
      ORDER BY occurred_at DESC LIMIT 1`);
    const getRecoverySeqs = db.prepare('SELECT anchor_seq FROM gap_scan WHERE group_id=? AND to_at<0 ORDER BY to_at DESC');
    const clearRecoverySeqs = db.prepare('DELETE FROM gap_scan WHERE group_id=? AND to_at<0');
    const countGapMsgs = db.prepare(`SELECT COUNT(*) n FROM messages WHERE group_id=? AND occurred_at>=? AND occurred_at<?
      AND message_seq IS NOT NULL`);
    const sampleGapMsg = db.prepare(`SELECT message_seq FROM messages WHERE group_id=? AND occurred_at>=? AND occurred_at<?
      AND message_seq IS NOT NULL ORDER BY occurred_at ASC LIMIT 1 OFFSET ?`);
    // 注意：不要在这里预编译。人机名单是运行时变化的，SQL 必须每次现拼，
    // 否则运行期间新加入的机器人要等重启才会被关系网过滤。
    const mentionEdgeSql = (includeIds = []) => `SELECT user_id, target_id, kind, SUM(n) AS n,
      MIN(occurred_at) AS min_at, MAX(occurred_at) AS max_at FROM message_mentions
      WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND target_id>0 AND kind IN ('at','reply')
        AND ${notBotSql('user_id', includeIds)} AND ${notBotSql('target_id', includeIds)}
      GROUP BY user_id, target_id, kind`;
    const memberNameRows = db.prepare(`SELECT m.user_id,
      COALESCE(NULLIF(m.latest_card,''), NULLIF(m.latest_nickname,''),
        (SELECT u.latest_nickname FROM users u WHERE u.user_id=m.user_id), CAST(m.user_id AS TEXT)) AS name
      FROM group_members m WHERE m.group_id=?`);
    function addCoverage(gid, kind, from, to, source = 'backfill') {
      if (!(from < to)) return;
      transaction(db, () => {
        const rows = db.prepare(`SELECT id,from_at,to_at FROM stats_coverage
          WHERE group_id=? AND kind=? AND from_at<=? AND to_at>=?`).all(gid, kind, to, from);
        let low = from, high = to;
        for (const row of rows) {
          low = Math.min(low, row.from_at);
          high = Math.max(high, row.to_at);
          db.prepare('DELETE FROM stats_coverage WHERE id=?').run(row.id);
        }
        db.prepare('INSERT INTO stats_coverage (group_id,kind,from_at,to_at,source,updated_at) VALUES (?,?,?,?,?,?)')
          .run(gid, kind, low, high, source, Math.floor(Date.now() / 1000));
      });
    }
    let rollups;
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='stats_daily'").get()) rollups = openRollups(db);
    let cursor = [0, 0];
    return {
      forget(key) {
        const now = Math.floor(Date.now() / 1000);
        transaction(db, () => { rememberRecall.run(key, now); forgetText.run(key); });
      },
      pruneRecalls(cutoff) { return pruneRecall.run(cutoff).changes === 5000; },
      pruneArchived(cutoff) {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='stats_archived_ids'").get()) return false;
        return db.prepare('DELETE FROM stats_archived_ids WHERE hash IN (SELECT hash FROM stats_archived_ids WHERE created_at < ? LIMIT 5000)').run(cutoff).changes === 5000;
      },
      textCount() { return countText.get().n; },
      clearTexts(limit = 5000) { return transaction(db, () => clearText.run(limit).changes); },
      pruneText(now, config) {
        if (!config.messageStatsTextRetentionDays || !config.messageStatsTextPerUser) return false;
        if (expireText.run(now - config.messageStatsTextRetentionDays * 86400).changes === 5000) return true;
        for (let i = 0; i < 32; i++) {
          const member = nextMember.get(...cursor);
          if (!member) { cursor = [0, 0]; return false; }
          const ids = [member.group_id, member.user_id];
          if (trimMember.run(...ids, 5000, config.messageStatsTextPerUser).changes === 5000) return true;
          cursor = ids;
        }
        return true;
      },
      knownHistoryGroups() { return db.prepare('SELECT group_id FROM history_policy').all(); },
      historyStatus(gid) {
        const all = gid ? db.prepare('SELECT group_id,days,seq,upper_at FROM manual_backfill WHERE group_id=?').all(gid)
          : db.prepare('SELECT group_id,days,seq,upper_at FROM manual_backfill').all();
        const covered = all.filter(row => row.days === -1 && row.seq === null).map(row => row.upper_at);
        const groups = new Map();
        for (const row of all) {
          const state = groups.get(row.group_id) || { group_id: row.group_id, partial: false, deepSeen: false, deepDone: false, gapDone: false, covered: null };
          if (row.seq !== null) state.partial = true;
          if (row.days === -2 || row.days === -3) {
            state.deepSeen = true;
            if (row.seq === null) state.deepDone = true;
          }
          if (row.days === -1 && row.seq === null) { state.gapDone = true; state.covered = state.covered == null ? row.upper_at : Math.min(state.covered, row.upper_at); }
          groups.set(row.group_id, state);
        }
        return {
          covered: covered.length ? Math.min(...covered) : null,
          partial: all.filter(row => row.seq !== null).length,
          completed: all.filter(row => row.seq === null).length,
          groups: [...groups.values()]
        };
      },
      observeGroup(gid, enabled, now) {
        const old = policy.get(gid);
        if (old?.enabled === Number(enabled)) return old.resume_at;
        const resume = old || !enabled ? now : 0;
        transaction(db, () => {
          setPolicy.run(gid, Number(enabled), resume);
          clearAuto.run(gid);
        });
        return resume;
      },
      updateHistoryDepth(gid, days, previousDefault) {
        const previous = getDepth.get(gid);
        if (previous?.days === days) return;
        transaction(db, () => {
          if (previous || days !== previousDefault) clearAuto.run(gid);
          saveDepth.run(gid, days);
        });
      },
      resetTextHistory(gid) {
        db.prepare("DELETE FROM manual_backfill WHERE group_id=? AND (days=-3 OR days LIKE 'text:%')").run(gid);
      },
      compactAfterCleanup(deleted, freeBytes, today) {
        if (!deleted) return null;
        const remaining = db.prepare('SELECT count(*) n FROM messages').get().n;
        const pages = db.prepare('PRAGMA page_count').get().page_count;
        const size = pages * db.prepare('PRAGMA page_size').get().page_size;
        const last = db.prepare("SELECT value FROM stats_maintenance WHERE name='vacuum'").get();
        if (deleted > remaining * 0.1 && freeBytes > size * 2 && last?.value !== today) {
          db.prepare("INSERT OR REPLACE INTO stats_maintenance VALUES ('vacuum',?)").run(today);
          db.exec('VACUUM');
          return { remaining, compacted: true };
        }
        return { remaining, compacted: false };
      },
      historyProgress(gid, self, days) { return progress.get(gid, self, days); },
      resetProgress(gid, self, days) { finish.run(gid, self, days); },
      maintenance(name) { return getMaintenance.get(name)?.value ?? null; },
      setMaintenance(name, value) { setMaintenance.run(name, String(value)); },
      historyFloor(gid) { return getFloor.get(gid)?.floor_at ?? 0; },
      setHistoryFloor(gid, floorAt, reason = '') { setFloor.run(gid, floorAt, reason, Math.floor(Date.now() / 1000)); },
      gapScan(gid, to) { return getGapScan.get(gid, to) ?? null; },
      saveGapScan(gid, to, anchor) { saveGapScan.run(gid, to, anchor ?? null, Math.floor(Date.now() / 1000)); },
      clearGapScan(gid, to) { clearGapScan.run(gid, to); },
      pruneGapScans(gid) { pruneGapScan.run(gid); },
      autoQueue() { return autoQueueRows.all().map(row => row.group_id); },
      saveAutoQueue(ids) {
        transaction(db, () => {
          clearAutoQueue.run();
          ids.forEach((gid, index) => insertAutoQueue.run(gid, index));
        });
      },
      coverage(gid, kind) { return coverageRows.all(gid, kind); },
      coverageDetailed(gid, kind) { return coverageDetailedRows.all(gid, kind); },
      read(sql, params = []) { return db.prepare(sql).all(...params).map(row => ({ ...row })); },
      mentionEdges(gid, from, to, options = {}) { return db.prepare(mentionEdgeSql(options.includeIds)).all(gid, from, to).map(row => ({ ...row })); },
      memberNames(gid) {
        const names = new Map();
        for (const row of memberNameRows.all(gid)) names.set(Number(row.user_id), row.name);
        return names;
      },
      pruneCoverage(now, config) {
        const metrics = now - config.messageStatsRetentionDays * 86400;
        const text = now - (config.messageStatsTextRetentionDays || 0) * 86400;
        transaction(db, () => {
          deleteCoverage.run('metrics', metrics);
          trimCoverage.run(metrics, 'metrics', metrics, metrics);
          if (text < now) {
            deleteCoverage.run('text', text);
            trimCoverage.run(text, 'text', text, text);
          }
        });
      },
      addCoverage(gid, kind, from, to, source) { addCoverage(gid, kind, from, to, source); },
      liveSessions() { return liveRows.all(); },
      openLive(gid, kind, self, now) { openLive.run(gid, kind, String(self), now, now); },
      heartbeatLive(gid, kind, self, now) { heartbeatLive.run(now, gid, kind, String(self)); },
      closeLive(row, end = row.last_safe_at) {
        if (end > row.started_at) addCoverage(row.group_id, row.kind, row.started_at, end, 'live');
        deleteLive.run(row.group_id, row.kind, row.self_id);
      },
      reconcileLive() { for (const row of liveRows.all()) this.closeLive(row); },
      findAnchor(gid, at) { return findAnchor.get(gid, at)?.message_seq ?? null; },
      findAnchors(gid, at, limit = 4) { return findAnchors.all(gid, at, limit).map(row => row.message_seq); },
      anchorTime(gid, seq) { return getAnchorTime.get(gid, seq)?.occurred_at ?? 0; },
      latestMessageSeq(gid) { return getLatestSeq.get(gid)?.message_seq ?? null; },
      recoveryAnchors(gid) { return getRecoverySeqs.all(gid).map(row => row.anchor_seq); },
      saveRecoveryAnchors(gid, seqs) {
        clearRecoverySeqs.run(gid);
        seqs.slice(0, 10).forEach((seq, index) => saveGapScan.run(gid, -index - 1, seq, Date.now()));
      },
      clearRecoveryAnchors(gid) { clearRecoverySeqs.run(gid); },
      sampleGapAnchors(gid, from, to) {
        const total = countGapMsgs.get(gid, from, to)?.n ?? 0;
        if (!total) return [];
        const seqs = [];
        for (let i = 0; i <= 20; i++) {
          const row = sampleGapMsg.get(gid, from, to, Math.floor((total - 1) * i / 20));
          if (row?.message_seq != null && !seqs.includes(row.message_seq)) seqs.push(row.message_seq);
        }
        return seqs;
      },
      write(rows, config, page) {
        if (config?.messageStatsRollup && !rollups) rollups = transaction(db, () => openRollups(db));
        return transaction(db, () => {
          let inserted = 0;
          let missingId = 0;
          let textsWritten = 0;
          const now = Math.floor(Date.now() / 1000);
          const pendingMentions = [];
          for (const row of rows) {
            const result = insert.run(...columns.map(key => key === 'created_at' ? now : row[key]));
            const { group_id, user_id, occurred_at: at } = row;
            const rowId = result.changes ? Number(result.lastInsertRowid)
              : existingMessage.get(row.dedupe_key, user_id, at)?.id;
            if (rowId && row.text && canRetainText(config, group_id) && at >= now - config.messageStatsTextRetentionDays * 86400) {
              if (saveText.run(rowId, group_id, user_id, at, row.text, row.dedupe_key).changes) {
                trimMember.run(group_id, user_id, 5000, config.messageStatsTextPerUser);
                textsWritten++;
              }
            }
            if (rowId && row.mentions?.length) pendingMentions.push({ row, rowId, at });
            if (!result.changes) continue;
            if (config?.messageStatsRollup) rollups.add(row, result.lastInsertRowid, config.messageStatsHourlyDays);
            group.run(group_id, row.group_name, at, at);
            user.run(user_id, row.nickname, at, at);
            member.run(group_id, user_id, row.nickname, row.card, row.title, row.role, at, at);
            inserted++;
            if (row.message_id === null) missingId++;
          }
          // 二阶段写入 @/回复 关系：同批消息都入库后再反查回复对象，
          // 重复消息（回填重扫、多 Bot 同群）只补缺失关系行，不重复累计。
          for (const { row, rowId, at } of pendingMentions) {
            for (const mention of row.mentions) {
              let targetId = Number(mention.target_id);
              if (mention.kind === 'reply' && mention.target_message_id) {
                const target = dedupeUser.get('mid:' + row.group_id + ':' + mention.target_message_id);
                if (target) targetId = target.user_id;
              }
              if (!Number.isSafeInteger(targetId)) continue;
              saveMention.run(rowId, row.group_id, row.user_id, mention.kind, targetId,
                mention.target_message_id ?? null, at, row.local_date, mention.n ?? 1);
            }
          }
          if (page) {
            if (page.done && !page.automatic) finish.run(...page.key);
            else checkpoint.run(...page.key, page.lower, page.upper, page.seq);
          }
          return { inserted, missingId, duplicates: rows.length - inserted, ...(page ? { textsWritten } : {}) };
        });
      },
      catchUpRollups(config) {
        if (!config.messageStatsRollup) return rollups && config.messageStatsHourlyDays > 0 ? rollups.trimHours(config.messageStatsHourlyDays) : false;
        rollups ??= transaction(db, () => openRollups(db));
        return transaction(db, () => rollups.catchUp(config.messageStatsHourlyDays));
      },
      prune(cutoff) {
        if (!rollups) return prune.run(cutoff).changes;
        return transaction(db, () => { rollups.archive(cutoff); return prune.run(cutoff).changes; });
      },
      probeWrite() { db.exec('PRAGMA user_version=2'); },
      close() { db.close(); }
    };
  } catch (err) {
    db.close();
    throw err;
  }
}

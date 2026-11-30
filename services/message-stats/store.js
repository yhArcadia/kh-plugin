/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 19:22:03
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 19:35:26
 * @FilePath: /kh-plugin/services/message-stats/store.js
 * @Description: 消息统计数据库操作
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { initialSchema } from './schema.js';
import { countColumns } from './event.js';

const columns = ['dedupe_key', 'message_id', 'group_id', 'user_id', 'self_id',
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
    db.exec('PRAGMA busy_timeout=100; PRAGMA foreign_keys=ON');
    const { user_version: version } = db.prepare('PRAGMA user_version').get();
    if (version > 1) throw Object.assign(new Error('统计库版本 ' + version + ' 高于当前版本 1'), { code: 'STATS_SCHEMA' });
    if (!version && db.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) {
      throw Object.assign(new Error('统计库包含未识别的旧表，请先核对文件'), { code: 'STATS_SCHEMA' });
    }
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL');
    if (!version) transaction(db, () => db.exec(initialSchema + '\nPRAGMA user_version=1;'));
    const insert = db.prepare('INSERT INTO messages (' + columns.join(', ') + ') VALUES (' +
      columns.map(() => '?').join(', ') + ') ON CONFLICT(dedupe_key) DO NOTHING');
    const group = snapshotStatement(db, 'groups', ['group_id'], ['group_name']);
    const user = snapshotStatement(db, 'users', ['user_id'], ['latest_nickname']);
    const member = snapshotStatement(db, 'group_members', ['group_id', 'user_id'],
      ['latest_nickname', 'latest_card', 'latest_title', 'latest_role']);
    const prune = db.prepare('DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE occurred_at < ? ORDER BY occurred_at LIMIT 5000)');
    return {
      write(rows) {
        return transaction(db, () => {
          let inserted = 0;
          let missingId = 0;
          const now = Math.floor(Date.now() / 1000);
          for (const row of rows) {
            const result = insert.run(...columns.map(key => key === 'created_at' ? now : row[key]));
            if (!result.changes) continue;
            const { group_id, user_id, occurred_at: at } = row;
            group.run(group_id, row.group_name, at, at);
            user.run(user_id, row.nickname, at, at);
            member.run(group_id, user_id, row.nickname, row.card, row.title, row.role, at, at);
            inserted++;
            if (row.message_id === null) missingId++;
          }
          return { inserted, missingId, duplicates: rows.length - inserted };
        });
      },
      prune(cutoff) { return prune.run(cutoff).changes; },
      probeWrite() { db.exec('PRAGMA user_version=1'); },
      close() { db.close(); }
    };
  } catch (err) {
    db.close();
    throw err;
  }
}

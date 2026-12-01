/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 21:32:33
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 21:46:29
 * @FilePath: /kh-plugin/services/message-stats/rollups.js
 * @Description: 发言统计滚动聚合
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */
import { createHash } from 'node:crypto';

function hourCutoff(days) {
  const iso = new Date(Date.now() - days * 86400000 + 8 * 3600000).toISOString();
  return Number(iso.slice(0, 13).replace(/[-T]/g, ''));
}

export function openRollups(db) {
  if (!db.prepare('PRAGMA table_info(messages)').all().some(col => col.name === 'aggregated')) {
    db.exec('ALTER TABLE messages ADD COLUMN aggregated INTEGER NOT NULL DEFAULT 0');
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_stats_unaggregated ON messages(id) WHERE aggregated=0;
    CREATE TABLE IF NOT EXISTS stats_archived_ids (
      hash BLOB PRIMARY KEY, created_at INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_stats_archived_created ON stats_archived_ids(created_at);`);
  function bucketTable(table) {
    db.exec('CREATE TABLE IF NOT EXISTS ' + table + ` (
      group_id INTEGER NOT NULL,user_id INTEGER NOT NULL,bucket INTEGER NOT NULL,
      messages INTEGER NOT NULL,chars INTEGER NOT NULL,images INTEGER NOT NULL,faces INTEGER NOT NULL,
      PRIMARY KEY(group_id,user_id,bucket)) WITHOUT ROWID`);
    return db.prepare('INSERT INTO ' + table + ` VALUES(?,?,?,1,?,?,?) ON CONFLICT(group_id,user_id,bucket)
      DO UPDATE SET messages=messages+1,chars=chars+excluded.chars,images=images+excluded.images,faces=faces+excluded.faces`);
  }
  const daily = bucketTable('stats_daily'), hourly = bucketTable('stats_hourly');
  const marked = db.prepare('UPDATE messages SET aggregated=1 WHERE id=?');
  const archived = db.prepare('SELECT 1 FROM stats_archived_ids WHERE hash=?');
  const remember = db.prepare('INSERT INTO stats_archived_ids (hash, created_at) VALUES (?,?) ON CONFLICT DO NOTHING');
  const hash = key => createHash('sha256').update(key).digest();
  const pending = db.prepare('SELECT * FROM messages WHERE aggregated=0 ORDER BY id LIMIT 500');
  const expired = db.prepare('SELECT dedupe_key,aggregated FROM messages WHERE occurred_at<? ORDER BY occurred_at,id LIMIT 5000');
  const trim = db.prepare('DELETE FROM stats_hourly WHERE (group_id,user_id,bucket) IN (SELECT group_id,user_id,bucket FROM stats_hourly WHERE bucket<? LIMIT 5000)');
  function add(row, id, cutoff) {
    if (!row.dedupe_key || !archived.get(hash(row.dedupe_key))) {
      const values = [row.text_chars, row.image_count, row.face_count + row.emoji_count];
      daily.run(row.group_id, row.user_id, row.local_date, ...values);
      if (row.local_hour >= cutoff) hourly.run(row.group_id, row.user_id, row.local_hour, ...values);
    }
    marked.run(id);
  }
  return {
    add(row, id, days) { add(row, id, hourCutoff(days)); },
    trimHours(days) { return trim.run(hourCutoff(days)).changes === 5000; },
    catchUp(days) {
      const cutoff = hourCutoff(days);
      const batch = pending.all();
      for (const row of batch) add(row, row.id, cutoff);
      return batch.length === 500 || trim.run(cutoff).changes === 5000;
    },
    archive(cutoff) {
      const now = Math.floor(Date.now() / 1000);
      for (const row of expired.all(cutoff)) if (row.aggregated && row.dedupe_key) remember.run(hash(row.dedupe_key), now);
    }
  };
}

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 19:22:03
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 19:35:10
 * @FilePath: /kh-plugin/services/message-stats/schema.js
 * @Description: 消息统计数据库表结构
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

export const initialSchema = `
CREATE TABLE IF NOT EXISTS groups (
  group_id INTEGER PRIMARY KEY,
  group_name TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  user_id INTEGER PRIMARY KEY,
  latest_nickname TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  latest_nickname TEXT,
  latest_card TEXT,
  latest_title TEXT,
  latest_role TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT,
  message_id TEXT,
  message_seq INTEGER,
  group_id INTEGER NOT NULL,
  user_id  INTEGER NOT NULL,
  self_id  INTEGER,
  occurred_at INTEGER NOT NULL,
  local_hour  INTEGER NOT NULL,
  local_date  INTEGER NOT NULL,
  local_month INTEGER NOT NULL,
  message_type TEXT NOT NULL DEFAULT 'group',
  primary_type TEXT NOT NULL,
  type_mask    INTEGER NOT NULL DEFAULT 0,
  card_kind    TEXT,
  segment_count      INTEGER NOT NULL DEFAULT 0,
  text_chars         INTEGER NOT NULL DEFAULT 0,
  text_segment_count INTEGER NOT NULL DEFAULT 0,
  image_count   INTEGER NOT NULL DEFAULT 0,
  face_count    INTEGER NOT NULL DEFAULT 0,
  emoji_count   INTEGER NOT NULL DEFAULT 0,
  at_count      INTEGER NOT NULL DEFAULT 0,
  reply_count   INTEGER NOT NULL DEFAULT 0,
  video_count   INTEGER NOT NULL DEFAULT 0,
  audio_count   INTEGER NOT NULL DEFAULT 0,
  file_count    INTEGER NOT NULL DEFAULT 0,
  json_count    INTEGER NOT NULL DEFAULT 0,
  xml_count     INTEGER NOT NULL DEFAULT 0,
  forward_count INTEGER NOT NULL DEFAULT 0,
  other_count   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_dedupe ON messages(dedupe_key);
CREATE INDEX IF NOT EXISTS idx_messages_user_time ON messages(group_id, user_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_messages_group_time ON messages(group_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_messages_hour  ON messages(group_id, local_hour);
CREATE INDEX IF NOT EXISTS idx_messages_month ON messages(group_id, local_month);
CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(occurred_at);

CREATE TABLE IF NOT EXISTS stats_coverage (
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
);
CREATE TABLE IF NOT EXISTS history_floor (
  group_id INTEGER PRIMARY KEY,
  floor_at INTEGER NOT NULL,
  reason TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS gap_scan (
  group_id INTEGER NOT NULL,
  to_at INTEGER NOT NULL,
  anchor_seq INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(group_id, to_at)
);
CREATE TABLE IF NOT EXISTS auto_backfill_queue (
  group_id INTEGER PRIMARY KEY,
  position INTEGER NOT NULL
);
`;

export const textSchema = `
CREATE TABLE message_texts (
  message_row_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  group_id INTEGER NOT NULL, user_id INTEGER NOT NULL, occurred_at INTEGER NOT NULL, text TEXT NOT NULL
);
CREATE INDEX idx_texts_member_time ON message_texts(group_id, user_id, occurred_at, message_row_id);
CREATE INDEX idx_texts_time ON message_texts(occurred_at);
`;

export const mentionsSchema = `
CREATE TABLE IF NOT EXISTS message_mentions (
  message_row_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  group_id    INTEGER NOT NULL,
  user_id     INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  target_id   INTEGER NOT NULL,
  target_message_id TEXT,
  occurred_at INTEGER NOT NULL,
  local_date  INTEGER NOT NULL,
  n           INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (message_row_id, kind, target_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_mentions_pair ON message_mentions(group_id, user_id, target_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_mentions_target ON message_mentions(group_id, target_id, user_id, occurred_at);
CREATE INDEX IF NOT EXISTS idx_mentions_time ON message_mentions(occurred_at);
`;

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 19:22:03
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 19:33:39
 * @FilePath: /kh-plugin/services/message-stats/event.js
 * @Description: 消息事件处理
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { isFulltextEnabled } from './fulltext.js';

const types = {
  text: [1, 'text_segment_count'], image: [2, 'image_count'], face: [4, 'face_count'],
  mface: [8, 'emoji_count'], at: [16, 'at_count'], reply: [32, 'reply_count'],
  video: [64, 'video_count'], record: [128, 'audio_count'], file: [256, 'file_count'],
  forward: [512, 'forward_count'], json: [1024, 'json_count'], xml: [2048, 'xml_count'],
  poke: [4096, 'other_count'], other: [16384, 'other_count']
};
const priority = ['text', 'image', 'forward', 'video', 'record', 'file', 'card', 'face',
  'mface', 'poke', 'at', 'reply', 'json', 'xml', 'other'];

export const countColumns = [...new Set(Object.values(types).map(([, column]) => column))];

function positiveId(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function cardKind(type, data) {
  if (typeof data !== 'string' || data.length > 65536) return null;
  if (type === 'xml') return /<msg\b/.test(data) ? 'xml' : null;
  try {
    const app = JSON.parse(data)?.app;
    if (typeof app !== 'string' || !app) return null;
    if (app.includes('miniapp')) return 'miniapp';
    if (app.includes('music')) return 'music';
    return app.includes('structmsg') ? 'link' : 'other';
  } catch { return null; }
}

export function canRetainText(config, groupId) {
  if (!config?.messageStatsEnabled) return false;
  const groups = config.messageStatsTextGroups || [];
  return isFulltextEnabled() && config.messageStatsRetainText === true &&
    (groups.length === 0 || groups.includes(groupId));
}

export function normalizeGroupMessage(e, config, isGroupAllowed) {
  if (!config.messageStatsEnabled || e?.message_type !== 'group' || e.guild_id || e.channel_id ||
    e.anonymous || e.sub_type === 'anonymous') return null;
  const group_id = positiveId(e.group_id);
  const user_id = positiveId(e.user_id);
  const self_id = positiveId(e.self_id);
  if (!group_id || !user_id || !self_id || user_id === self_id || !isGroupAllowed(group_id, config) ||
    config.messageStatsExcludeGroups.includes(group_id) || config.userBlacklist.includes(user_id)) return null;

  const occurred_at = positiveId(e.time);
  if (!occurred_at || occurred_at > 253402271999) return null;
  // 云崽的统计日按上海时间切分，本地测试也使用相同边界。
  const date = new Date((occurred_at + 8 * 3600) * 1000);
  const local_month = date.getUTCFullYear() * 100 + date.getUTCMonth() + 1;
  const local_date = local_month * 100 + date.getUTCDate();
  const message_id = typeof e.message_id === 'string' && e.message_id.length > 0
    ? e.message_id : Number.isSafeInteger(e.message_id) ? String(e.message_id) : null;
  const seqNumber = typeof e.message_seq === 'number' || (typeof e.message_seq === 'string' && /^-?\d+$/.test(e.message_seq))
    ? Number(e.message_seq) : null;
  const message_seq = Number.isSafeInteger(seqNumber) && seqNumber !== 0 ? seqNumber : null;
  const segments = Array.isArray(e.message) ? e.message : [e.message];
  const counts = Object.fromEntries(countColumns.map(column => [column, 0]));
  const mentions = new Map();
  const addMention = (kind, targetId, extra) => {
    const key = kind + ':' + targetId;
    const current = mentions.get(key);
    if (current) current.n++;
    else mentions.set(key, { kind, target_id: targetId, n: 1, ...extra });
  };
  let type_mask = 0;
  let card_kind = null;
  let text = '';
  for (const segment of segments) {
    const type = typeof segment === 'string' ? 'text' : segment?.type;
    const [bit, column] = Object.hasOwn(types, type) ? types[type] : types.other;
    counts[column]++;
    type_mask |= bit;
    if (type === 'text') text += typeof segment === 'string' ? segment : String(segment.text ?? '');
    if (type === 'json' || type === 'xml') card_kind ??= cardKind(type, segment.data);
    if (type === 'at') {
      if (segment.qq === 'all') addMention('at_all', -1);
      else {
        const target = positiveId(segment.qq);
        if (target) addMention('at', target);
      }
    } else if (type === 'reply') {
      const targetMessageId = typeof segment.id === 'string' && segment.id
        ? segment.id : Number.isSafeInteger(segment.id) ? String(segment.id) : null;
      if (targetMessageId) addMention('reply', 0, { target_message_id: targetMessageId });
    }
  }
  if (card_kind) type_mask |= 8192;
  const primary_type = priority.find(type => type_mask & (type === 'card' ? 8192 : types[type][0])) || 'other';
  const str = value => typeof value === 'string' && value.length ? value : null;
  return {
    group_id, user_id, self_id, message_id, message_seq, dedupe_key: message_id === null ? null : 'mid:' + group_id + ':' + message_id,
    ...(message_id !== null && text && canRetainText(config, group_id) ? { text } : {}),
    occurred_at, local_month, local_date, local_hour: local_date * 100 + date.getUTCHours(),
    primary_type, type_mask, card_kind, text_chars: Array.from(text.trim()).length,
    segment_count: segments.length, ...counts, mentions: [...mentions.values()], group_name: str(e.group_name),
    nickname: str(e.sender?.nickname), card: str(e.sender?.card), title: str(e.sender?.title), role: str(e.sender?.role)
  };
}

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-13 01:23:12
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-13 14:58:53
 * @FilePath: /kh-plugin/services/message-stats/report.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { notBotSql } from './bots.js';

const DAY = 86400;
const TZ = 8 * 3600;
const LENGTH_LABELS = ['1-4字', '5-15字', '16-50字', '50字+'];
const TYPE_META = {
  text: ['文字', '#38BDF8'], image: ['图片', '#FB923C'], face: ['表情', '#FBBF24'], mface: ['表情', '#FBBF24'],
  record: ['语音', '#A78BFA'], video: ['视频', '#F472B6'], forward: ['转发', '#34D399'], file: ['文件', '#60A5FA'],
  json: ['卡片', '#FBBF24'], xml: ['卡片', '#FBBF24'], card: ['卡片', '#FBBF24'],
  at: ['提及', '#93C5FD'], reply: ['回复', '#93C5FD'], poke: ['戳一戳', '#C4B5FD'], other: ['其他', '#94A3B8']
};
const POWER_TIERS = [
  ['核心主力', '#0284C7'], ['常驻群友', '#38BDF8'], ['偶尔冒泡', '#7DD3FC'], ['潜水员', '#BAE6FD']
];

const MEMBER_CMD = /^#?(?:发言统计|kh发言)/;
const GROUP_CMD = /^#?(?:发言统计群|群发言统计)/;

export function parseStatsArgs(msg, now = Math.floor(Date.now() / 1000)) {
  const source = String(msg ?? '').trim();
  const mode = GROUP_CMD.test(source) ? 'group' : MEMBER_CMD.test(source) ? 'member' : null;
  if (!mode) throw new Error('用法：#发言统计 [7天/30天/全部] [@成员]  或  #发言统计群 [7天/30天/全部]');
  const rest = source.replace(mode === 'group' ? GROUP_CMD : MEMBER_CMD, '')
    .replace(/\[CQ:[^\]]*\]/g, ' ').trim();
  let days = null;
  for (const arg of rest.split(/\s+/).filter(Boolean)) {
    if (arg === '全部') { days = null; continue; }
    const match = arg.match(/^(\d+)天$/);
    if (match) {
      const value = Number(match[1]);
      if (value >= 1 && value <= 730) { days = value; continue; }
    }
    throw new Error('天数请用 1–730 天或「全部」，用法：#发言统计 [7天/30天/全部] [@成员]  或  #发言统计群 [7天/30天/全部]');
  }
  return { mode, days, start: days ? now + 1 - days * DAY : 0, end: now + 1 };
}

function dateIntOf(ts) {
  return Number(new Date((ts + TZ) * 1000).toISOString().slice(0, 10).replaceAll('-', ''));
}
function tsOfDateInt(dateInt) {
  const text = String(dateInt).padStart(8, '0');
  const y = Number(text.slice(0, 4)), m = Number(text.slice(4, 6)), d = Number(text.slice(6, 8));
  return Date.UTC(y, m - 1, d) / 1000 - TZ;
}
function formatDateInt(dateInt) {
  const text = String(dateInt).padStart(8, '0');
  return text.slice(0, 4) + '-' + text.slice(4, 6) + '-' + text.slice(6, 8);
}
function dayNumber(dateInt) { return Math.floor((tsOfDateInt(dateInt) + TZ) / DAY); }
function weekdayMon(dateInt) {
  const text = String(dateInt).padStart(8, '0');
  const day = new Date(Date.UTC(Number(text.slice(0, 4)), Number(text.slice(4, 6)) - 1, Number(text.slice(6, 8)))).getUTCDay();
  return (day + 6) % 7; // 0=周一
}
function formatCompact(value) {
  const n = Number(value) || 0;
  if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, '') + '亿';
  if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  return n.toLocaleString('zh-CN');
}
function percent(part, total, digits = 1) {
  if (!total) return '0%';
  return (part / total * 100).toFixed(digits).replace(/\.0$/, '') + '%';
}
function percentileRank(value, values) {
  const list = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (list.length < 2) return 0.5;
  let below = 0, equal = 0;
  for (const item of list) {
    if (item < value) below++;
    else if (item === value) equal++;
  }
  return Math.max(0.05, Math.min(0.98, (below + equal / 2) / list.length));
}
function mergeIntervals(rows) {
  const list = rows.map(row => ({ from: Number(row.from_at), to: Number(row.to_at) }))
    .filter(item => Number.isFinite(item.from) && Number.isFinite(item.to) && item.from < item.to)
    .sort((a, b) => a.from - b.from);
  const merged = [];
  for (const item of list) {
    const last = merged[merged.length - 1];
    if (last && item.from <= last.to) last.to = Math.max(last.to, item.to);
    else merged.push({ ...item });
  }
  return merged;
}
function coveredAt(intervals, dayStart) {
  const dayEnd = dayStart + DAY;
  return intervals.some(item => item.from < dayEnd && item.to > dayStart);
}
function runOverlap(intervals, start, end) {
  return intervals.reduce((sum, item) => sum + Math.max(0, Math.min(item.to, end) - Math.max(item.from, start)), 0);
}
function consecutiveDays(dates) {
  const nums = [...new Set(dates)].map(dayNumber).sort((a, b) => a - b);
  let best = 0, run = 0, previous = null;
  for (const day of nums) {
    run = previous !== null && day === previous + 1 ? run + 1 : 1;
    if (run > best) best = run;
    previous = day;
  }
  return best;
}

function resolvePeriod(store, gid, days, now, includeIds = []) {
  const todayStart = Math.floor((now + TZ) / DAY) * DAY - TZ;
  if (days) return { start: todayStart - (days - 1) * DAY, end: now + 1, days, all: false };
  const row = store.read('SELECT MIN(occurred_at) AS minAt FROM messages WHERE group_id=? AND ' + notBotSql('user_id', includeIds), [gid])[0];
  if (!row || !row.minAt) return { start: todayStart, end: now + 1, days: null, all: true, empty: true };
  return { start: Number(row.minAt), end: now + 1, days: null, all: true };
}

function loadGroupRows(store, gid, start, end) {
  return store.read(`SELECT local_date AS date, local_hour % 100 AS hour, COUNT(*) AS n,
    SUM(text_chars) AS chars, SUM(image_count) AS images,
    SUM(face_count + emoji_count) AS faces, SUM(at_count + reply_count) AS inter
    FROM messages WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND ${notBotSql('user_id')}
    GROUP BY local_date, hour`, [gid, start, end]);
}
function loadMemberRows(store, gid, start, end, includeIds = []) {
  return store.read(`SELECT user_id AS id, COUNT(*) AS n, SUM(text_chars) AS chars,
    SUM(image_count + face_count + emoji_count) AS media,
    SUM(at_count + reply_count) AS inter,
    SUM(CASE WHEN local_hour % 100 < 6 THEN 1 ELSE 0 END) AS night,
    SUM(CASE WHEN local_hour % 100 >= 6 AND local_hour % 100 < 9 THEN 1 ELSE 0 END) AS morning
    FROM messages WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND ${notBotSql('user_id', includeIds)}
    GROUP BY user_id`, [gid, start, end]);
}
function loadTypes(store, gid, start, end, userId) {
  const params = [gid, start, end];
  let sql = 'SELECT primary_type AS type, COUNT(*) AS n FROM messages WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND ' + notBotSql('user_id', userId ? [userId] : []);
  if (userId) { sql += ' AND user_id=?'; params.push(userId); }
  sql += ' GROUP BY primary_type';
  return store.read(sql, params);
}
function loadLengths(store, gid, start, end, userId) {
  const params = [gid, start, end];
  let sql = `SELECT CASE WHEN text_chars<=4 THEN '1-4字' WHEN text_chars<=15 THEN '5-15字'
    WHEN text_chars<=50 THEN '16-50字' ELSE '50字+' END AS label, COUNT(*) AS n
    FROM messages WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND text_chars>0 AND ${notBotSql('user_id', userId ? [userId] : [])}`;
  if (userId) { sql += ' AND user_id=?'; params.push(userId); }
  sql += ' GROUP BY label';
  return store.read(sql, params);
}
function loadMentions(store, gid, start, end, includeIds = []) {
  return store.read(`SELECT user_id, target_id, SUM(n) AS n FROM message_mentions
    WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND target_id>0 AND kind IN ('at','reply')
      AND ${notBotSql('user_id', includeIds)} AND ${notBotSql('target_id', includeIds)}
    GROUP BY user_id, target_id`, [gid, start, end]);
}
function buildTypes(rows, total) {
  const merged = new Map();
  for (const row of rows) {
    const meta = TYPE_META[row.type] || TYPE_META.other;
    merged.set(meta[0], (merged.get(meta[0]) || 0) + Number(row.n || 0));
  }
  const list = [...merged.entries()].map(([name, n]) => ({ name, n }))
    .sort((a, b) => b.n - a.n);
  const top = list.slice(0, 5);
  const rest = list.slice(5).reduce((sum, item) => sum + item.n, 0);
  if (rest) top.push({ name: '其他', n: rest });
  const labelColor = new Map();
  for (const meta of Object.values(TYPE_META)) labelColor.set(meta[0], meta[1]);
  return top.map(item => ({
    name: item.name,
    percent: total ? Math.round(item.n / total * 1000) / 10 : 0,
    color: labelColor.get(item.name) || '#94A3B8'
  }));
}
function buildLengths(rows) {
  const map = new Map(rows.map(row => [row.label, Number(row.n || 0)]));
  const total = LENGTH_LABELS.reduce((sum, label) => sum + (map.get(label) || 0), 0);
  return LENGTH_LABELS.map(label => ({
    label,
    percent: total ? Math.round((map.get(label) || 0) / total * 1000) / 10 : 0
  }));
}
function buildHours(rows) {
  const hours = Array(24).fill(0);
  for (const row of rows) hours[Number(row.hour) || 0] += Number(row.n || 0);
  return hours;
}
function buildWeekdayHours(rows) {
  const matrix = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const row of rows) {
    const date = Number(row.date);
    matrix[weekdayMon(date)][Number(row.hour) || 0] += Number(row.n || 0);
  }
  return matrix;
}
function buildRhythm(rows) {
  const workday = Array(24).fill(0), weekend = Array(24).fill(0);
  for (const row of rows) {
    const date = Number(row.date), hour = Number(row.hour) || 0, n = Number(row.n) || 0;
    const weekday = weekdayMon(date);
    if (weekday >= 5) weekend[hour] += n;
    else workday[hour] += n;
  }
  return { workday, weekend };
}
function buildDayMap(rows) {
  const map = new Map();
  for (const row of rows) {
    const date = Number(row.date);
    if (!map.has(date)) map.set(date, Array(24).fill(0));
    map.get(date)[Number(row.hour) || 0] += Number(row.n) || 0;
  }
  return map;
}
function buildDays60(dayMap, intervals, todayStart) {
  const list = [];
  const todayInt = dateIntOf(todayStart);
  for (let offset = 59; offset >= 0; offset--) {
    const ts = todayStart - offset * DAY;
    const dateInt = dateIntOf(ts);
    const missing = dateInt > todayInt || !coveredAt(intervals, ts);
    list.push({
      date: formatDateInt(dateInt).slice(5),
      missing,
      hours: dayMap.get(dateInt) || Array(24).fill(0)
    });
  }
  return list;
}
function buildCalendar(dayMap, intervals, todayStart) {
  const shifted = new Date((todayStart + TZ) * 1000);
  const endYear = shifted.getUTCFullYear(), endMonth = shifted.getUTCMonth();
  const todayInt = dateIntOf(todayStart);
  const months = [];
  for (let offset = 11; offset >= 0; offset--) {
    const first = new Date(Date.UTC(endYear, endMonth - offset, 1));
    const year = first.getUTCFullYear(), month = first.getUTCMonth();
    const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    const startWd = new Date(Date.UTC(year, month, 1)).getUTCDay();
    const days = [];
    for (let day = 1; day <= daysInMonth; day++) {
      const dateInt = year * 10000 + (month + 1) * 100 + day;
      const covered = dateInt <= todayInt && coveredAt(intervals, tsOfDateInt(dateInt));
      if (!covered) days.push(-1);
      else {
        const hours = dayMap.get(dateInt);
        days.push(hours ? hours.reduce((sum, n) => sum + n, 0) : 0);
      }
    }
    months.push({ name: (month + 1) + '月', startWd, days });
  }
  return months;
}
function buildHighlights(rows) {
  const peak = new Map();
  let peakHour = { date: 0, hour: 0, count: 0 };
  for (const row of rows) {
    const date = Number(row.date), hour = Number(row.hour) || 0, n = Number(row.n) || 0;
    const key = date + ':' + hour;
    if (n > peakHour.count) peakHour = { date, hour, count: n };
    peak.set(date, (peak.get(date) || 0) + n);
  }
  let peakImage = { date: 0, count: 0 };
  const imageByDate = new Map();
  for (const row of rows) {
    const date = Number(row.date);
    imageByDate.set(date, (imageByDate.get(date) || 0) + (Number(row.images) || 0));
  }
  for (const [date, count] of imageByDate) if (count > peakImage.count) peakImage = { date, count };
  const activeDates = [...new Set(rows.filter(row => Number(row.n) > 0).map(row => Number(row.date)))];
  const peakLabel = peakHour.date
    ? formatDateInt(peakHour.date).slice(5) + ' ' + String(peakHour.hour).padStart(2, '0') + ':00'
    : '暂无';
  return {
    peakHour: { time: peakLabel, count: peakHour.count },
    peakImage: { date: peakImage.date ? formatDateInt(peakImage.date).slice(5) : '暂无', count: peakImage.count },
    streak: { days: consecutiveDays(activeDates) }
  };
}
function buildPeakDay(rows) {
  const byDate = new Map();
  for (const row of rows) {
    const date = Number(row.date);
    byDate.set(date, (byDate.get(date) || 0) + (Number(row.n) || 0));
  }
  let best = { date: 0, count: 0 };
  for (const [date, count] of byDate) if (count > best.count) best = { date, count };
  return { date: best.date ? formatDateInt(best.date).slice(5) : '暂无', count: best.count };
}
function buildBestPairs(mentions, names, limit = 5) {
  const pairs = new Map();
  for (const row of mentions) {
    const from = Number(row.user_id), to = Number(row.target_id), n = Number(row.n) || 0;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from === to || n <= 0) continue;
    const key = from < to ? from + ':' + to : to + ':' + from;
    if (!pairs.has(key)) pairs.set(key, { a: Math.min(from, to), b: Math.max(from, to), ab: 0, ba: 0 });
    const pair = pairs.get(key);
    if (from === pair.a) pair.ab += n; else pair.ba += n;
  }
  const top = [...pairs.values()].filter(pair => pair.ab > 0 && pair.ba > 0)
    .map(pair => ({
      leftId: pair.a, rightId: pair.b,
      leftName: names.get(pair.a) || String(pair.a),
      rightName: names.get(pair.b) || String(pair.b),
      leftCount: pair.ab, rightCount: pair.ba,
      count: pair.ab + pair.ba
    }))
    .sort((a, b) => b.count - a.count).slice(0, limit);
  const maxDir = Math.max(...top.flatMap(pair => [pair.leftCount, pair.rightCount]), 1);
  return top.map(pair => ({
    ...pair,
    leftWidth: Math.max(6, Math.round(pair.leftCount / maxDir * 100)),
    rightWidth: Math.max(6, Math.round(pair.rightCount / maxDir * 100))
  }));
}
function buildInteractions(mentions, targetId, names, limit = 5) {
  const out = new Map(), incoming = new Map();
  for (const row of mentions) {
    const from = Number(row.user_id), to = Number(row.target_id), n = Number(row.n) || 0;
    if (n <= 0) continue;
    if (from === targetId && to !== targetId) out.set(to, (out.get(to) || 0) + n);
    if (to === targetId && from !== targetId) incoming.set(from, (incoming.get(from) || 0) + n);
  }
  const build = map => {
    const list = [...map.entries()].map(([id, count]) => ({
      id, name: names.get(id) || String(id), count,
      mutual: (out.get(id) || 0) > 0 && (incoming.get(id) || 0) > 0
    })).sort((a, b) => b.count - a.count).slice(0, limit);
    const max = list[0]?.count || 1;
    return list.map(item => ({ ...item, barWidth: Math.max(8, Math.round(item.count / max * 100)) }));
  };
  return { myInteractions: build(out), interactionsToMe: build(incoming) };
}
function buildRadar(statsList, memberRow, groupTotals) {
  const keys = ['talk', 'depth', 'face', 'night', 'interact'];
  const getters = {
    talk: row => row.n,
    depth: row => row.n ? row.chars / row.n : 0,
    face: row => row.n ? row.media / row.n : 0,
    night: row => row.n ? row.night / row.n : 0,
    interact: row => row.n ? row.inter / row.n : 0
  };
  const values = {};
  for (const key of keys) values[key] = statsList.map(getters[key]);
  const radar = {}, radarAvg = {};
  for (const key of keys) {
    radar[key] = Math.max(0.08, Math.min(0.98, percentileRank(getters[key](memberRow), values[key])));
    radarAvg[key] = Math.max(0.08, Math.min(0.98, percentileRank(getters[key](groupTotals), values[key])));
  }
  return { radar, radarAvg };
}
function buildTags(memberRow, groupTotals, percentiles) {
  const n = memberRow.n || 0;
  const night = n ? memberRow.night / n : 0;
  const media = n ? memberRow.media / n : 0;
  const morning = n ? memberRow.morning / n : 0;
  const avgChars = n ? memberRow.chars / n : 0;
  const tags = [];
  if (night >= 0.25) tags.push({ name: '深夜活跃', class: 'tag-purple' });
  if (media >= 0.3) tags.push({ name: '表情包大户', class: 'tag-amber' });
  if (percentiles.talk >= 0.8) tags.push({ name: '话痨潜力股', class: 'tag-blue' });
  if (percentiles.depth >= 0.8 && avgChars >= 20) tags.push({ name: '长文大师', class: 'tag-green' });
  if (percentiles.interact >= 0.8) tags.push({ name: '互动达人', class: 'tag-purple' });
  if (morning >= 0.35) tags.push({ name: '早起的鸟', class: 'tag-amber' });
  if (percentiles.talk <= 0.2) tags.push({ name: '偶尔冒泡', class: 'tag-blue' });
  if (!tags.length) tags.push({ name: '群友', class: 'tag-blue' });
  return tags.slice(0, 3);
}
function buildPowerTiers(statsList, totalMessages) {
  const sorted = [...statsList].sort((a, b) => b.n - a.n);
  const total = sorted.length;
  if (!total || !totalMessages) return { powerTiers: [], powerSummary: '暂无足够数据' };
  const cuts = [Math.ceil(total * 0.1), Math.ceil(total * 0.4), Math.ceil(total * 0.7), total];
  const tiers = [];
  let cursor = 0;
  for (let i = 0; i < cuts.length; i++) {
    const slice = sorted.slice(cursor, cuts[i]);
    cursor = cuts[i];
    const sum = slice.reduce((acc, row) => acc + row.n, 0);
    tiers.push({
      name: POWER_TIERS[i][0],
      color: POWER_TIERS[i][1],
      percent: Math.round(sum / totalMessages * 1000) / 10
    });
  }
  const topShare = tiers[0]?.percent || 0;
  return { powerTiers: tiers.filter(tier => tier.percent > 0), powerSummary: '前 10% 活跃成员贡献了全群 ' + topShare + '% 的消息' };
}
function buildRanking(statsList, names, limit = 10) {
  const sorted = [...statsList].sort((a, b) => b.n - a.n).slice(0, limit);
  const max = sorted[0]?.n || 1;
  return sorted.map(row => ({
    id: row.id,
    name: names.get(row.id) || String(row.id),
    count: row.n, chars: row.chars,
    countText: formatCompact(row.n), charsText: formatCompact(row.chars),
    barWidth: Math.round(row.n / max * 100)
  }));
}
function buildTrend(store, gid, period, targetId) {
  if (!period.days) return null;
  const length = period.days * DAY;
  const previousStart = period.start - length;
  const params = [gid, previousStart, period.start];
  let sql = 'SELECT COUNT(*) AS n FROM messages WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND ' + notBotSql('user_id', targetId ? [targetId] : []);
  if (targetId) { sql += ' AND user_id=?'; params.push(targetId); }
  const row = store.read(sql, params)[0];
  const previous = Number(row?.n || 0);
  if (!previous) return null;
  const current = Number(store.read('SELECT COUNT(*) AS n FROM messages WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND ' + notBotSql('user_id', targetId ? [targetId] : []) + (targetId ? ' AND user_id=?' : ''), targetId ? [gid, period.start, period.end, targetId] : [gid, period.start, period.end])[0]?.n || 0);
  const change = Math.round((current - previous) / previous * 100);
  if (!Number.isFinite(change)) return null;
  return (change >= 0 ? '+' : '') + change + '%';
}
function buildCommon(store, gid, options, userId) {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const includeIds = userId ? [Number(userId)] : [];
  const period = resolvePeriod(store, gid, options.days, now, includeIds);
  const intervals = mergeIntervals(store.coverage(gid, 'metrics'));
  const names = store.memberNames(gid) || new Map();
  const groupRows = loadGroupRows(store, gid, period.start, period.end);
  const memberRows = loadMemberRows(store, gid, period.start, period.end, includeIds);
  const mentions = loadMentions(store, gid, period.start, period.end, includeIds);
  const totalMessages = groupRows.reduce((sum, row) => sum + (Number(row.n) || 0), 0);
  const totalChars = groupRows.reduce((sum, row) => sum + (Number(row.chars) || 0), 0);
  const totalImages = groupRows.reduce((sum, row) => sum + (Number(row.images) || 0), 0);
  const totalFaces = groupRows.reduce((sum, row) => sum + (Number(row.faces) || 0), 0);
  const totalInter = groupRows.reduce((sum, row) => sum + (Number(row.inter) || 0), 0);
  const activeDates = [...new Set(groupRows.filter(row => Number(row.n) > 0).map(row => Number(row.date)))];
  const startDateInt = dateIntOf(period.start), endDateInt = dateIntOf(now);
  const totalDays = Math.max(1, dayNumber(endDateInt) - dayNumber(startDateInt) + 1);
  const groupDayMap = buildDayMap(groupRows);
  const groupHours = buildHours(groupRows);
  const groupRhythm = buildRhythm(groupRows);
  const groupWeekday = buildWeekdayHours(groupRows);
  const groupTotals = {
    n: totalMessages, chars: totalChars, media: groupRows.reduce((sum, row) => sum + (Number(row.faces) || 0) + (Number(row.images) || 0), 0),
    night: memberRows.reduce((sum, row) => sum + (Number(row.night) || 0), 0),
    inter: totalInter
  };
  const coverageRate = (() => {
    if (!totalMessages) return '0%';
    const start = period.start, end = Math.min(period.end, now);
    const covered = runOverlap(intervals, start, end);
    return percent(covered, Math.max(1, end - start));
  })();
  return {
    now, period, intervals, names, groupRows, memberRows, mentions,
    totalMessages, totalChars, totalImages, totalFaces, totalInter,
    activeDates, startDateInt, endDateInt, totalDays, groupDayMap,
    groupHours, groupRhythm, groupWeekday, groupTotals, coverageRate
  };
}
function rangeMeta(period) {
  const nowTs = Math.max(period.start, period.end - 1);
  return {
    rangeText: period.days ? '最近 ' + period.days + ' 天' : '全部数据',
    startDate: formatDateInt(dateIntOf(period.start)),
    endDate: formatDateInt(dateIntOf(nowTs)),
    chartTotalDays: Math.max(1, dayNumber(dateIntOf(nowTs)) - dayNumber(dateIntOf(period.start)) + 1)
  };
}

export function buildGroupStats(store, gid, options = {}) {
  const base = buildCommon(store, gid, options, null);
  const { totalMessages, totalChars, activeDates, totalDays, groupRows, groupDayMap, intervals } = base;
  const range = rangeMeta(base.period);
  const types = buildTypes(loadTypes(store, gid, base.period.start, base.period.end), totalMessages);
  const lengths = buildLengths(loadLengths(store, gid, base.period.start, base.period.end));
  const ranking = buildRanking(base.memberRows.filter(row => row.n > 0), base.names);
  const bestPairs = buildBestPairs(base.mentions, base.names);
  const power = buildPowerTiers(base.memberRows.filter(row => row.n > 0), totalMessages);
  const highlights = buildHighlights(groupRows);
  const peakDay = buildPeakDay(groupRows);
  const fields = {
    ...range,
    groupName: options.groupName || String(gid),
    groupId: gid,
    coverageRate: base.coverageRate,
    total: totalMessages,
    totalText: formatCompact(totalMessages),
    chars: totalChars,
    charsText: formatCompact(totalChars),
    avgChars: totalMessages ? (totalChars / totalMessages).toFixed(1).replace(/\.0$/, '') : '0',
    activeDays: activeDates.length,
    totalDays,
    activeRate: percent(activeDates.length, totalDays),
    trend: buildTrend(store, gid, base.period, null),
    peakDay,
    types, lengthDistribution: lengths, highlights,
    ranking, bestPairs,
    powerTiers: power.powerTiers, powerSummary: power.powerSummary
  };
  const chartData = {
    total: totalMessages,
    hours: base.groupHours,
    workdayHours: base.groupRhythm.workday,
    weekendHours: base.groupRhythm.weekend,
    weekdayHours: base.groupWeekday,
    days60: buildDays60(groupDayMap, intervals, Math.floor((base.now + TZ) / DAY) * DAY - TZ),
    calendarMonths: buildCalendar(groupDayMap, intervals, Math.floor((base.now + TZ) / DAY) * DAY - TZ)
  };
  const avatarIds = new Set();
  for (const item of ranking) avatarIds.add(item.id);
  for (const item of bestPairs) { avatarIds.add(item.leftId); avatarIds.add(item.rightId); }
  return { fields, chartData, period: { start: base.period.start, end: base.period.end }, avatarIds: [...avatarIds].filter(id => Number.isSafeInteger(id) && id > 0) };
}

export function buildMemberStats(store, gid, options = {}) {
  const userId = Number(options.userId);
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('成员号码无效');
  const base = buildCommon(store, gid, options, userId);
  const { totalMessages, totalChars, memberRows, mentions, names, intervals } = base;
  const range = rangeMeta(base.period);
  const memberRowsAll = memberRows.filter(row => row.n > 0).map(row => ({
    id: Number(row.id), n: Number(row.n) || 0, chars: Number(row.chars) || 0,
    media: Number(row.media) || 0, inter: Number(row.inter) || 0,
    night: Number(row.night) || 0, morning: Number(row.morning) || 0
  }));
  const memberRow = memberRowsAll.find(row => row.id === userId) || { id: userId, n: 0, chars: 0, media: 0, inter: 0, night: 0, morning: 0 };
  const memberDayRows = store.read(`SELECT local_date AS date, local_hour % 100 AS hour, COUNT(*) AS n,
    SUM(text_chars) AS chars, SUM(image_count) AS images
    FROM messages WHERE group_id=? AND user_id=? AND occurred_at>=? AND occurred_at<? AND ${notBotSql('user_id', [userId])}
    GROUP BY local_date, hour`, [gid, userId, base.period.start, base.period.end]);
  const memberDayMap = buildDayMap(memberDayRows);
  const memberHours = buildHours(memberDayRows);
  const memberRhythm = buildRhythm(memberDayRows);
  const memberWeekday = buildWeekdayHours(memberDayRows);
  const memberTypes = buildTypes(loadTypes(store, gid, base.period.start, base.period.end, userId), memberRow.n);
  const memberLengths = buildLengths(loadLengths(store, gid, base.period.start, base.period.end, userId));
  const highlights = buildHighlights(memberDayRows);
  const peakDay = buildPeakDay(memberDayRows);
  const sortedMembers = [...memberRowsAll].sort((a, b) => b.n - a.n);
  const rank = sortedMembers.findIndex(row => row.id === userId) + 1;
  const share = memberRow.n && totalMessages ? memberRow.n / totalMessages : 0;
  const percentiles = {
    talk: percentileRank(memberRow.n, memberRowsAll.map(row => row.n)),
    depth: percentileRank(memberRow.n ? memberRow.chars / memberRow.n : 0, memberRowsAll.map(row => row.n ? row.chars / row.n : 0)),
    face: percentileRank(memberRow.n ? memberRow.media / memberRow.n : 0, memberRowsAll.map(row => row.n ? row.media / row.n : 0)),
    night: percentileRank(memberRow.n ? memberRow.night / memberRow.n : 0, memberRowsAll.map(row => row.n ? row.night / row.n : 0)),
    interact: percentileRank(memberRow.n ? memberRow.inter / memberRow.n : 0, memberRowsAll.map(row => row.n ? row.inter / row.n : 0))
  };
  const radarPack = buildRadar(memberRowsAll, memberRow, base.groupTotals);
  const interactions = buildInteractions(mentions, userId, names);
  const fields = {
    ...range,
    groupName: options.groupName || String(gid),
    groupId: gid,
    userId,
    nickname: names.get(userId) || String(userId),
    total: memberRow.n,
    totalText: formatCompact(memberRow.n),
    chars: memberRow.chars,
    charsText: formatCompact(memberRow.chars),
    avgChars: memberRow.n ? (memberRow.chars / memberRow.n).toFixed(1).replace(/\.0$/, '') : '0',
    activeDays: new Set(memberDayRows.filter(row => Number(row.n) > 0).map(row => Number(row.date))).size,
    totalDays: range.chartTotalDays,
    activeRate: percent(new Set(memberDayRows.filter(row => Number(row.n) > 0).map(row => Number(row.date))).size, range.chartTotalDays),
    dailyAvg: memberRow.n && new Set(memberDayRows.filter(row => Number(row.n) > 0).map(row => Number(row.date))).size
      ? (memberRow.n / new Set(memberDayRows.filter(row => Number(row.n) > 0).map(row => Number(row.date))).size).toFixed(1).replace(/\.0$/, '')
      : '0',
    trend: buildTrend(store, gid, base.period, userId),
    rank: rank || sortedMembers.length,
    shareText: percent(share * 100, 100),
    tags: buildTags(memberRow, base.groupTotals, percentiles),
    peakDay,
    types: memberTypes, lengthDistribution: memberLengths, highlights,
    myInteractions: interactions.myInteractions,
    interactionsToMe: interactions.interactionsToMe
  };
  const chartData = {
    total: memberRow.n,
    hours: memberHours,
    groupHours: base.groupHours,
    radar: radarPack.radar,
    radarAvg: radarPack.radarAvg,
    workdayHours: memberRhythm.workday,
    weekendHours: memberRhythm.weekend,
    weekdayHours: memberWeekday,
    days60: buildDays60(memberDayMap, intervals, Math.floor((base.now + TZ) / DAY) * DAY - TZ),
    calendarMonths: buildCalendar(memberDayMap, intervals, Math.floor((base.now + TZ) / DAY) * DAY - TZ)
  };
  const avatarIds = new Set([userId]);
  for (const item of interactions.myInteractions) avatarIds.add(item.id);
  for (const item of interactions.interactionsToMe) avatarIds.add(item.id);
  fields.id = userId;
  return { fields, chartData, period: { start: base.period.start, end: base.period.end }, avatarIds: [...avatarIds].filter(id => Number.isSafeInteger(id) && id > 0) };
}
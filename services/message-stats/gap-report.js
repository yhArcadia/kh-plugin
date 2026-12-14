/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-13 20:42:59
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 18:40:13
 * @FilePath: /kh-plugin/services/message-stats/gap-report.js
 * @Description: 空洞报告————把 stats_coverage 的覆盖区间转成“时间轴 + 空洞列表”，供 #kh空洞 出图。
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { coverageRows, gapsFor } from './coverage.js';
import { formatDuration } from '../../utils/format.js';

const DAY = 86400;
const TZ = 8 * 3600;

const dayOf = ts => Math.floor((ts + TZ) / DAY);
const pad = value => String(value).padStart(2, '0');

function dateText(ts) {
  const date = new Date((ts + TZ) * 1000);
  return pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate());
}
function clockText(ts) {
  const date = new Date((ts + TZ) * 1000);
  return pad(date.getUTCHours()) + ':' + pad(date.getUTCMinutes());
}
function dateTime(ts) {
  return dateText(ts) + ' ' + clockText(ts);
}
function percent(value, total) {
  return total > 0 ? Math.round(value / total * 1000) / 10 : 0;
}

export function buildGapReport(store, gid, { days = 3, now = Math.floor(Date.now() / 1000) } = {}) {
  const spanDays = Math.max(1, Math.min(60, Math.floor(Number(days) || 3)));
  const span = spanDays * DAY;
  const from = now - span;
  const intervals = coverageRows(store, gid, 'metrics', now);
  const gaps = gapsFor(from, now, intervals);

  const segments = [];
  let cursor = from;
  for (const row of intervals) {
    const start = Math.max(row.from, from);
    const end = Math.min(row.to, now);
    if (end <= start) continue;
    if (start > cursor) segments.push({ kind: 'gap', from: cursor, to: start });
    segments.push({ kind: 'cover', from: start, to: end });
    cursor = Math.max(cursor, end);
  }
  if (cursor < now) segments.push({ kind: 'gap', from: cursor, to: now });

  const total = now - from;
  const covered = segments.filter(item => item.kind === 'cover')
    .reduce((sum, item) => sum + (item.to - item.from), 0);
  const bars = segments.map(item => ({
    kind: item.kind,
    left: percent(item.from - from, total),
    width: Math.max(0.2, percent(item.to - item.from, total))
  }));

  const gapRows = gaps.map(gap => {
    let messages = 0;
    try {
      const row = store.read('SELECT COUNT(*) AS n FROM messages WHERE group_id=? AND occurred_at>=? AND occurred_at<?',
        [gid, gap.from, gap.to])[0];
      messages = Number(row?.n || 0);
    } catch { /* ignore */ }
    return { from: gap.from, to: gap.to, seconds: gap.to - gap.from, messages };
  }).sort((a, b) => b.seconds - a.seconds);

  const today = dayOf(now);
  const dayRows = [];
  for (let index = 0; index < spanDays; index++) {
    const day = today - (spanDays - 1) + index;
    const start = day * DAY - TZ;
    const end = start + DAY;
    const a = Math.max(start, from);
    const b = Math.min(end, now);
    if (b <= a) continue;
    const coveredSeconds = intervals.reduce((sum, row) =>
      sum + Math.max(0, Math.min(row.to, b) - Math.max(row.from, a)), 0);
    dayRows.push({
      label: dateText(start),
      coverage: percent(Math.min(coveredSeconds, b - a), b - a),
      gaps: gaps.filter(gap => gap.to > a && gap.from < b).length
    });
  }

  const gapTotal = gaps.reduce((sum, gap) => sum + (gap.to - gap.from), 0);
  const maxGap = gaps.reduce((max, gap) => Math.max(max, gap.to - gap.from), 0);
  const fields = {
    groupId: gid,
    days: spanDays,
    rangeText: dateTime(from) + ' → ' + dateTime(now),
    coverageText: percent(covered, total) + '%',
    gapCount: gaps.length,
    gapTotalText: gapTotal ? formatDuration(gapTotal) : '0 分钟',
    maxGapText: maxGap ? formatDuration(maxGap) : '无',
    bars,
    dayRows,
    gaps: gapRows.slice(0, 10).map(item => ({
      when: dateTime(item.from) + ' → ' + clockText(item.to),
      duration: formatDuration(item.seconds),
      messages: item.messages
    })),
    hasMoreGaps: gapRows.length > 10,
    moreGapText: gapRows.length > 10 ? '另有 ' + (gapRows.length - 10) + ' 段未列出' : ''
  };
  return { fields };
}

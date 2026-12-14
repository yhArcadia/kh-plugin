/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-02 17:25:18
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 23:03:41
 * @FilePath: /kh-plugin/services/message-stats/coverage.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

export function mergeIntervals(rows) {
  const sorted = rows
    .map(row => ({ from: Number(row.from_at ?? row.from), to: Number(row.to_at ?? row.to) }))
    .filter(row => Number.isSafeInteger(row.from) && Number.isSafeInteger(row.to) && row.from < row.to)
    .sort((a, b) => a.from - b.from);
  const merged = [];
  for (const row of sorted) {
    const last = merged.at(-1);
    if (last && row.from <= last.to) last.to = Math.max(last.to, row.to);
    else merged.push({ ...row });
  }
  return merged;
}

export function gapsFor(from, to, rows) {
  const gaps = [];
  let cursor = from;
  for (const row of mergeIntervals(rows)) {
    if (row.to <= cursor) continue;
    if (row.from >= to) break;
    if (row.from > cursor) gaps.push({ from: cursor, to: Math.min(row.from, to) });
    cursor = Math.max(cursor, row.to);
    if (cursor >= to) break;
  }
  if (cursor < to) gaps.push({ from: cursor, to });
  return gaps.filter(gap => gap.from < gap.to);
}

export function coverageRows(store, gid, kind, now, options = {}) {
  let rows;
  if (options.ignoreEmpty) {
    rows = typeof store.coverageDetailed === 'function' ? store.coverageDetailed(gid, kind) : store.coverage(gid, kind);
    rows = (rows || []).filter(row => String(row?.source ?? '') !== 'empty');
  } else {
    rows = store.coverage(gid, kind);
  }
  for (const live of store.liveSessions()) {
    if (Number(live.group_id) === Number(gid) && live.kind === kind) {
      const safe = Number(live.last_safe_at);
      rows.push({ from_at: live.started_at, to_at: now - safe <= 120 ? now : safe });
    }
  }
  return mergeIntervals(rows);
}

export function unionGaps(a, b) {
  return mergeIntervals([...a, ...b]);
}

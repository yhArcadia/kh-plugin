/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-15 01:28:45
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-15 16:17:43
 * @FilePath: /kh-plugin/services/message-stats/rhythm.js
 * @Description: 基于发言时间估算熬夜、早起、养生指数。
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { notBotSql } from './bots.js';

const DAY = 86400;
const TZ = 8 * 3600;
export const RHYTHM_MIN_MESSAGES = 20;
export const RHYTHM_MIN_ACTIVE_DAYS = 3;

export const RHYTHM_KINDS = {
  night: { title: '熬夜榜', key: 'night' },
  early: { title: '早起榜', key: 'early' },
  health: { title: '养生榜', key: 'health' }
};

export function resolveRhythmPeriod(store, gid, days, now = Math.floor(Date.now() / 1000)) {
  if (days) {
    const todayStart = Math.floor((now + TZ) / DAY) * DAY - TZ;
    return { start: todayStart - (days - 1) * DAY, end: now + 1, days };
  }
  const row = store.read('SELECT MIN(occurred_at) AS minAt FROM messages WHERE group_id=? AND ' + notBotSql('user_id'), [gid])[0];
  if (!row?.minAt) return { start: now, end: now + 1, days: null, empty: true };
  return { start: Number(row.minAt), end: now + 1, days: null };
}

function pct(value) {
  return Math.max(0, Math.min(100, Math.round(value * 100)));
}

// 生成作息画像与三榜；只返回样本充足的成员
export function buildRhythmBoard(store, gid, start, end, options = {}) {
  const minMessages = Number.isSafeInteger(options.minMessages) && options.minMessages > 0
    ? options.minMessages : RHYTHM_MIN_MESSAGES;
  const minActiveDays = Number.isSafeInteger(options.minActiveDays) && options.minActiveDays > 0
    ? options.minActiveDays : RHYTHM_MIN_ACTIVE_DAYS;
  const names = options.names || store.memberNames?.(gid) || new Map();
  const params = [gid, start, end];
  const rows = store.read(`SELECT user_id AS id, COUNT(*) AS n,
      SUM(CASE WHEN local_hour % 100 < 6 THEN 1 ELSE 0 END) AS night,
      SUM(CASE WHEN local_hour % 100 BETWEEN 6 AND 8 THEN 1 ELSE 0 END) AS morning,
      COUNT(DISTINCT local_date) AS active_days,
      COUNT(DISTINCT CASE WHEN local_hour % 100 < 6 THEN local_date END) AS night_days
    FROM messages WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND ${notBotSql('user_id')}
    GROUP BY user_id`, params);
  const dayRows = store.read(`SELECT user_id AS id, local_date, MIN(local_hour % 100) AS first_hour
    FROM messages WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND ${notBotSql('user_id')}
    GROUP BY user_id, local_date`, params);
  const firstHours = new Map();
  for (const row of dayRows) {
    const key = String(row.id);
    let list = firstHours.get(key);
    if (!list) { list = []; firstHours.set(key, list); }
    const hour = Number(row.first_hour);
    if (Number.isFinite(hour)) list.push(hour);
  }

  const members = [];
  for (const row of rows) {
    const id = Number(row.id);
    const n = Number(row.n) || 0;
    const activeDays = Number(row.active_days) || 0;
    if (n < minMessages || activeDays < minActiveDays) continue;
    const night = Number(row.night) || 0;
    const nightDays = Number(row.night_days) || 0;
    const morning = Number(row.morning) || 0;
    const hours = firstHours.get(String(row.id)) || [];
    const earlyDays = hours.filter(hour => hour >= 6 && hour <= 8).length;
    const nightRatio = n ? night / n : 0;
    const earlyRatio = activeDays ? earlyDays / activeDays : 0;
    let regular = 0;
    if (hours.length >= 2) {
      const mean = hours.reduce((sum, value) => sum + value, 0) / hours.length;
      const variance = hours.reduce((sum, value) => sum + (value - mean) ** 2, 0) / hours.length;
      regular = Math.max(0, Math.min(1, 1 - Math.sqrt(variance) / 6));
    } else if (hours.length === 1) regular = 1;
    const healthValue = 0.5 * (1 - nightRatio) + 0.3 * earlyRatio + 0.2 * regular;
    members.push({
      id,
      name: names.get(id) || names.get(String(id)) || String(id),
      n, night, nightDays, morning, activeDays, earlyDays,
      nightRatio, earlyRatio, regular, healthValue,
      nightPercent: pct(nightRatio),
      earlyPercent: pct(earlyRatio),
      regularPercent: pct(regular),
      healthScore: pct(healthValue),
      dayPercent: pct(1 - nightRatio)
    });
  }

  const sorted = {
    night: [...members].sort((a, b) => (b.nightRatio - a.nightRatio) || (b.n - a.n) || (a.id - b.id)),
    early: [...members].sort((a, b) => (b.earlyRatio - a.earlyRatio) || (b.activeDays - a.activeDays) || (a.id - b.id)),
    health: [...members].sort((a, b) => (b.healthValue - a.healthValue) || (b.n - a.n) || (a.id - b.id))
  };
  const boards = {
    night: sorted.night.map((item, index) => ({
      rank: index + 1, id: item.id, name: item.name,
      score: item.nightPercent,
      scoreText: item.nightPercent + '%',
      detail: '凌晨 ' + item.night + ' 条 / 共 ' + item.n + ' 条 · 活跃 ' + item.nightDays + ' 天'
    })),
    early: sorted.early.map((item, index) => ({
      rank: index + 1, id: item.id, name: item.name,
      score: item.earlyPercent,
      scoreText: item.earlyPercent + '%',
      detail: '首条 6–9 点：' + item.earlyDays + '/' + item.activeDays + ' 天'
    })),
    health: sorted.health.map((item, index) => ({
      rank: index + 1, id: item.id, name: item.name,
      score: item.healthScore,
      scoreText: item.healthScore + '',
      detail: '不熬夜 ' + item.dayPercent + '% · 早起 ' + item.earlyPercent + '% · 规律 ' + item.regularPercent + '%'
    }))
  };
  return { eligibleCount: members.length, members, boards, minMessages, minActiveDays };
}

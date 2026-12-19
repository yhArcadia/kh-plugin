/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-18 20:51:17
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-19 21:38:28
 * @FilePath: /kh-plugin/services/guess-member/pool.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { notBotSql } from '../message-stats/bots.js'

export const DEFAULT_AVATAR_HEADTIME = 631152000000
export const STATS_WINDOW_DAYS = 30
export const MIN_ACTIVE_DAYS = 3
export const MIN_ACTIVE_DAY_RATIO = 0.5
export const MIN_MSG_SHARE = 0.03
export const RELAXED_ACTIVE_DAY_RATIO = 0.3
export const RELAXED_MSG_SHARE = 0.01
export const RELAXED_TOP_LIMIT = 15
export const MIN_DB_CANDIDATES = 5
export const RECENT_AVOID_MAX = 5
export const NEW_AVATAR_DAYS = 3
export const NEW_AVATAR_WEIGHT_FACTOR = 0.3

const DAY_SEC = 86400

/**
 * 从发言统计库筛选近期活跃群友作为猜群友候选池
 * 规则：活跃天数 >= 窗口有效记录天数的 50% 或 发言条数 >= 本群总发言的 3%，不足 5 人时阶梯放宽
 */
export function selectDbCandidates(store, groupId, {
  selfId = '',
  memberSet = null,
  windowDays = STATS_WINDOW_DAYS,
  activeDayRatio = MIN_ACTIVE_DAY_RATIO,
  msgShare = MIN_MSG_SHARE,
  minCandidates = MIN_DB_CANDIDATES,
  strictOnly = false,
  nowSec = Math.floor(Date.now() / 1000)
} = {}) {
  if (!store || typeof store.read !== 'function') return []
  const gid = Number(groupId)
  if (!Number.isSafeInteger(gid) || gid <= 0) return []

  const fromAt = nowSec - windowDays * DAY_SEC
  const toAt = nowSec + 1
  const botSql = notBotSql('user_id')

  const totalRow = store.read(
    `SELECT COUNT(*) AS total_msgs,
            COUNT(DISTINCT local_date) AS group_active_days
     FROM messages
     WHERE group_id = ? AND occurred_at >= ? AND occurred_at < ? AND ${botSql}`,
    [gid, fromAt, toAt]
  )[0]
  const totalMsgs = Number(totalRow?.total_msgs) || 0
  const groupActiveDays = Number(totalRow?.group_active_days) || 0
  if (totalMsgs <= 0 || groupActiveDays <= 0) return []

  const rows = store.read(
    `SELECT user_id AS id,
            COUNT(*) AS msg_count,
            COUNT(DISTINCT local_date) AS active_days,
            MAX(occurred_at) AS last_sent_at
     FROM messages
     WHERE group_id = ? AND occurred_at >= ? AND occurred_at < ? AND ${botSql}
     GROUP BY user_id`,
    [gid, fromAt, toAt]
  )

  const names = store.memberNames?.(gid) || new Map()
  const selfStr = String(selfId || '')
  const all = []

  for (const row of rows) {
    const userId = String(row.id)
    if (!userId || userId === selfStr) continue
    if (memberSet && !memberSet.has(userId)) continue
    const numId = Number(row.id)
    const msgCount = Number(row.msg_count) || 0
    const activeDays = Number(row.active_days) || 0
    const nickname = names.get(numId) || names.get(userId) || userId
    all.push({
      userId,
      nickname: String(nickname || userId),
      msgCount,
      activeDays,
      lastSentAt: Number(row.last_sent_at) || 0,
      msgShare: msgCount / totalMsgs,
      activeDayRatio: activeDays / groupActiveDays,
      groupTotalMsgs: totalMsgs,
      groupActiveDays,
      source: 'db'
    })
  }

  all.sort((a, b) =>
    (b.msgCount - a.msgCount) ||
    (b.activeDays - a.activeDays) ||
    (Number(a.userId) - Number(b.userId))
  )
  all.forEach((item, index) => {
    item.rank = index + 1
  })

  const minDaysStrict = Math.max(1, Math.ceil(groupActiveDays * activeDayRatio))
  const minMsgsStrict = Math.max(1, Math.ceil(totalMsgs * msgShare))
  const strict = all.filter(m => m.activeDays >= minDaysStrict || m.msgCount >= minMsgsStrict)

  if (strict.length >= minCandidates || strictOnly || all.length < minCandidates) {
    return strict
  }

  const minDaysRelaxed = Math.max(1, Math.ceil(groupActiveDays * RELAXED_ACTIVE_DAY_RATIO))
  const minMsgsRelaxed = Math.max(1, Math.ceil(totalMsgs * RELAXED_MSG_SHARE))
  const relaxed = all.filter(m => m.activeDays >= minDaysRelaxed || m.msgCount >= minMsgsRelaxed)
  if (relaxed.length >= minCandidates) {
    return relaxed
  }

  return all.slice(0, RELAXED_TOP_LIMIT)
}

/**
 * 分析历史头像与群档案记录：判断是否默认头像、头像年龄、换头次数及群身份字段
 */
export function analyzeAvatarHistory(history, nowMs = Date.now()) {
  if (!Array.isArray(history) || !history.length) {
    return {
      isDefaultAvatar: false,
      avatarAgeSec: null,
      avatarCount: 0,
      joinTime: null,
      role: '',
      title: ''
    }
  }

  const uniqueHeads = new Set()
  let joinTime = null
  let role = ''
  let title = ''

  for (const record of history) {
    if (record?.headtime && Number(record.headtime) !== DEFAULT_AVATAR_HEADTIME) {
      uniqueHeads.add(Number(record.headtime))
    }
    if (record?.join_time) {
      const jt = Number(record.join_time)
      if (Number.isFinite(jt) && jt > 0) {
        joinTime = jt > 1e12 ? Math.floor(jt / 1000) : jt
      }
    }
  }

  const latest = history.at(-1) || {}
  if (typeof latest.role === 'string' && latest.role) role = latest.role
  if (typeof latest.title === 'string' && latest.title) title = latest.title

  for (let i = history.length - 1; i >= 0; i--) {
    const record = history[i]
    if (record?.headtime && Number(record.headtime) !== DEFAULT_AVATAR_HEADTIME) {
      const ageSec = Math.max(0, Math.floor((nowMs - Number(record.headtime)) / 1000))
      return {
        isDefaultAvatar: false,
        avatarAgeSec: ageSec,
        avatarCount: uniqueHeads.size,
        joinTime,
        role,
        title
      }
    }
  }

  const hasDefault = history.some(
    record => Number(record?.headtime) === DEFAULT_AVATAR_HEADTIME ||
      String(record?.headtimeGMT || '').includes('1990')
  )
  return {
    isDefaultAvatar: hasDefault,
    avatarAgeSec: null,
    avatarCount: uniqueHeads.size,
    joinTime,
    role,
    title
  }
}

/**
 * 根据 HTTP Last-Modified 响应头判断是否为 1990 年默认头像
 */
export function isDefaultAvatarLastModified(lastModified) {
  return Boolean(lastModified && String(lastModified).includes('1990'))
}

/**
 * 计算候选群友抽中权重：综合发言量（log1p）、近期活跃衰减与新头像降权
 */
export function computeCandidateWeight(candidate, {
  nowSec = Math.floor(Date.now() / 1000),
  newAvatarDays = NEW_AVATAR_DAYS,
  newAvatarFactor = NEW_AVATAR_WEIGHT_FACTOR
} = {}) {
  const base = candidate?.msgCount > 0 ? Math.log1p(candidate.msgCount) : 1
  let recency = 1
  if (candidate?.lastSentAt > 0) {
    const daysAgo = Math.max(0, (nowSec - candidate.lastSentAt) / DAY_SEC)
    recency = 0.5 + 0.5 * Math.exp(-daysAgo / 14)
  }
  const avatarFactor = (
    candidate?.avatarAgeSec != null &&
    candidate.avatarAgeSec < newAvatarDays * DAY_SEC
  ) ? newAvatarFactor : 1

  return Math.max(0.01, base * recency * avatarFactor)
}

/**
 * 过滤最近几局已出过的群友；若过滤后为空则回退原候选池
 */
export function filterRecentAnswers(candidates, recentUserIds, maxAvoid = RECENT_AVOID_MAX) {
  if (!Array.isArray(candidates) || !candidates.length) return []
  const avoidCount = Math.min(maxAvoid, Math.floor(candidates.length / 2))
  if (avoidCount <= 0 || !Array.isArray(recentUserIds) || !recentUserIds.length) {
    return candidates
  }
  const recentSet = new Set(recentUserIds.slice(-avoidCount).map(String))
  const filtered = candidates.filter(candidate => !recentSet.has(String(candidate.userId)))
  return filtered.length ? filtered : candidates
}

/**
 * 按 weight 加权无放回随机排序（Efraimidis-Spirakis 算法）
 */
export function weightedOrder(candidates, rng = Math.random) {
  if (!Array.isArray(candidates) || candidates.length <= 1) {
    return Array.isArray(candidates) ? [...candidates] : []
  }
  return candidates
    .map(item => {
      const w = Number(item?.weight) > 0 ? Number(item.weight) : 1
      const u = Math.min(1 - 1e-12, Math.max(1e-12, Number(rng())))
      return { item, key: Math.pow(u, 1 / w) }
    })
    .sort((a, b) => b.key - a.key)
    .map(entry => entry.item)
}

/**
 * 为已放大到完整头像的最后一轮提示构建发言数据线索
 */
export function buildMemberTextHint(store, groupId, userId, {
  windowDays = STATS_WINDOW_DAYS,
  nowSec = Math.floor(Date.now() / 1000)
} = {}) {
  if (!store || typeof store.read !== 'function') return ''
  const gid = Number(groupId)
  const uid = Number(userId)
  if (!Number.isSafeInteger(gid) || gid <= 0 || !Number.isSafeInteger(uid) || uid <= 0) return ''

  const fromAt = nowSec - windowDays * DAY_SEC
  const toAt = nowSec + 1

  const summary = store.read(
    `SELECT COUNT(*) AS msg_count,
            COUNT(DISTINCT local_date) AS active_days,
            SUM(CASE WHEN local_hour % 100 < 6 THEN 1 ELSE 0 END) AS night_count,
            SUM(CASE WHEN local_hour % 100 BETWEEN 6 AND 8 THEN 1 ELSE 0 END) AS morning_count
     FROM messages
     WHERE group_id = ? AND user_id = ? AND occurred_at >= ? AND occurred_at < ?`,
    [gid, uid, fromAt, toAt]
  )[0]

  const msgCount = Number(summary?.msg_count) || 0
  if (msgCount <= 0) return ''

  const activeDays = Number(summary?.active_days) || 0
  const nightCount = Number(summary?.night_count) || 0
  const morningCount = Number(summary?.morning_count) || 0

  const peakRow = store.read(
    `SELECT (local_hour % 100) AS hour, COUNT(*) AS n
     FROM messages
     WHERE group_id = ? AND user_id = ? AND occurred_at >= ? AND occurred_at < ?
     GROUP BY hour
     ORDER BY n DESC, hour ASC
     LIMIT 1`,
    [gid, uid, fromAt, toAt]
  )[0]

  const parts = [
    activeDays > 0
      ? `近${windowDays}天发言 ${msgCount} 条（活跃 ${activeDays} 天）`
      : `近${windowDays}天发言 ${msgCount} 条`
  ]

  if (peakRow && peakRow.hour !== null && peakRow.hour !== undefined) {
    parts.push(`常在 ${Number(peakRow.hour)} 点出没`)
  }

  if (msgCount >= 20) {
    if (nightCount / msgCount >= 0.3) {
      parts.push('夜猫子')
    } else if (morningCount / msgCount >= 0.3) {
      parts.push('早起党')
    }
  }

  return parts.join(' · ')
}

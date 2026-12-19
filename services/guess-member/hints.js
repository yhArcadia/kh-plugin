/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-18 23:30:50
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-19 21:38:18
 * @FilePath: /kh-plugin/services/guess-member/hints.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { notBotSql } from '../message-stats/bots.js'
import { canWordCloud, buildWordCloud } from '../message-stats/wordcloud.js'

export const MAX_HINTS = 5

const DAY_SEC = 86400
const MEANINGFUL_CHAR_RE = /[\u4e00-\u9fffA-Za-z0-9]/
const NON_SYMBOL_RE = /[\u4e00-\u9fffA-Za-z0-9\s]/

function shuffleWithRng(list, rng = Math.random) {
  const copy = [...list]
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.max(0, Math.min(0.999999, rng())) * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

/**
 * 构建昵称/群名片的轻/重线索（避免单字名被秒杀）
 */
export function buildNameClues(name, rng = Math.random) {
  const trimmed = String(name || '').trim()
  const chars = Array.from(trimmed)
  const len = chars.length
  if (!len) return { light: '', strong: '' }

  const tags = []
  if (/[A-Za-z]/.test(trimmed)) tags.push('含英文')
  if (/\d/.test(trimmed)) tags.push('含数字')
  if (chars.some(ch => !NON_SYMBOL_RE.test(ch))) tags.push('含符号')

  const light = tags.length
    ? `名字共 ${len} 个字（${tags.join('、')}）`
    : `名字共 ${len} 个字`

  let strong = ''
  const meaningfulIndices = []
  chars.forEach((ch, idx) => {
    if (MEANINGFUL_CHAR_RE.test(ch)) meaningfulIndices.push(idx)
  })

  if (len === 2) {
    const pool = meaningfulIndices.length ? meaningfulIndices : [0, 1]
    const revealIdx = pool[Math.floor(Math.max(0, Math.min(0.999999, rng())) * pool.length)]
    const masked = chars.map((ch, idx) => (idx === revealIdx ? ch : '？')).join('')
    strong = `名字形态：「${masked}」`
  } else if (len >= 3) {
    const options = []
    const lastChar = chars[len - 1]
    if (MEANINGFUL_CHAR_RE.test(lastChar)) {
      options.push(`名字以「${lastChar}」结尾`)
    }
    if (meaningfulIndices.length) {
      const idx = meaningfulIndices[Math.floor(Math.max(0, Math.min(0.999999, rng())) * meaningfulIndices.length)]
      const ch = chars[idx]
      options.push(`名字包含「${ch}」字`)
      const masked = chars.map((c, i) => (i === idx ? c : '？')).join('')
      options.push(`名字形态：「${masked}」`)
    }
    if (options.length) {
      strong = options[Math.floor(Math.max(0, Math.min(0.999999, rng())) * options.length)]
    }
  }

  return { light, strong }
}

/**
 * 构建群身份与历史档案线索（入群时长、换头习惯、头衔/管理）
 */
export function buildProfileClues(profile, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
  const clues = []
  if (!profile) return clues

  const joinTime = Number(profile.joinTime) || 0
  if (joinTime > 0 && joinTime < nowSec) {
    const days = Math.floor((nowSec - joinTime) / DAY_SEC)
    if (days >= 365) {
      const years = (days / 365).toFixed(1).replace(/\.0$/, '')
      clues.push(`入群约 ${years} 年的老资历`)
    } else if (days >= 30) {
      clues.push(`入群约 ${Math.floor(days / 30)} 个月`)
    } else if (days >= 1) {
      clues.push(`入群仅 ${days} 天的新人`)
    }
  }

  const avatarCount = Number(profile.avatarCount) || 0
  const avatarAgeSec = profile.avatarAgeSec
  if (avatarCount >= 5) {
    clues.push(`记录换过 ${avatarCount} 次头像的换头达人`)
  } else if (avatarAgeSec != null && avatarAgeSec >= 90 * DAY_SEC) {
    clues.push(`当前头像已坚持用了 ${Math.floor(avatarAgeSec / DAY_SEC)} 天`)
  }

  if (profile.role === 'owner') {
    clues.push('身份是群主')
  } else if (profile.role === 'admin') {
    clues.push('身份是群管理')
  }

  const title = String(profile.title || '').trim()
  if (title) {
    clues.push(`拥有 ${Array.from(title).length} 字专属头衔`)
  }

  return clues
}

/**
 * 构建发言量与排名段、作息时段、发言风格偏好线索
 */
export function buildActivityAndStyleClues(store, groupId, userId, {
  windowDays = 30,
  nowSec = Math.floor(Date.now() / 1000)
} = {}) {
  if (!store || typeof store.read !== 'function') {
    return { volumeClue: '', rhythmClue: '', styleClue: '', summaryText: '' }
  }
  const gid = Number(groupId)
  const uid = Number(userId)
  if (!Number.isSafeInteger(gid) || gid <= 0 || !Number.isSafeInteger(uid) || uid <= 0) {
    return { volumeClue: '', rhythmClue: '', styleClue: '', summaryText: '' }
  }

  const fromAt = nowSec - windowDays * DAY_SEC
  const toAt = nowSec + 1

  const summary = store.read(
    `SELECT COUNT(*) AS msg_count,
            COUNT(DISTINCT local_date) AS active_days,
            SUM(CASE WHEN local_hour % 100 < 6 THEN 1 ELSE 0 END) AS night_count,
            SUM(CASE WHEN local_hour % 100 BETWEEN 6 AND 8 THEN 1 ELSE 0 END) AS morning_count,
            SUM(CASE WHEN image_count > 0 OR face_count > 0 OR emoji_count > 0 THEN 1 ELSE 0 END) AS media_msgs,
            SUM(text_chars) AS total_chars
     FROM messages
     WHERE group_id = ? AND user_id = ? AND occurred_at >= ? AND occurred_at < ?`,
    [gid, uid, fromAt, toAt]
  )[0]

  const msgCount = Number(summary?.msg_count) || 0
  if (msgCount <= 0) {
    return { volumeClue: '', rhythmClue: '', styleClue: '', summaryText: '' }
  }

  const activeDays = Number(summary?.active_days) || 0
  const nightCount = Number(summary?.night_count) || 0
  const morningCount = Number(summary?.morning_count) || 0
  const mediaMsgs = Number(summary?.media_msgs) || 0
  const totalChars = Number(summary?.total_chars) || 0

  const rankRow = store.read(
    `SELECT COUNT(*) AS higher_count FROM (
       SELECT user_id, COUNT(*) AS n
       FROM messages
       WHERE group_id = ? AND occurred_at >= ? AND occurred_at < ? AND ${notBotSql('user_id')}
       GROUP BY user_id
       HAVING n > ?
     )`,
    [gid, fromAt, toAt, msgCount]
  )[0]
  const rank = (Number(rankRow?.higher_count) || 0) + 1
  const rankTag = rank <= 3 ? '，本群前 3' : rank <= 5 ? '，本群前 5' : rank <= 10 ? '，本群前 10' : ''

  const volumeClue = activeDays > 0
    ? `近${windowDays}天发言 ${msgCount} 条（活跃 ${activeDays} 天${rankTag}）`
    : `近${windowDays}天发言 ${msgCount} 条${rankTag ? `（${rankTag.slice(1)}）` : ''}`

  const peakRow = store.read(
    `SELECT (local_hour % 100) AS hour, COUNT(*) AS n
     FROM messages
     WHERE group_id = ? AND user_id = ? AND occurred_at >= ? AND occurred_at < ?
     GROUP BY hour
     ORDER BY n DESC, hour ASC
     LIMIT 1`,
    [gid, uid, fromAt, toAt]
  )[0]

  let rhythmClue = ''
  if (peakRow && peakRow.hour !== null && peakRow.hour !== undefined) {
    rhythmClue = `常在 ${Number(peakRow.hour)} 点出没`
    if (msgCount >= 20) {
      if (nightCount / msgCount >= 0.3) rhythmClue += ' · 夜猫子'
      else if (morningCount / msgCount >= 0.3) rhythmClue += ' · 早起党'
    }
  }

  let styleClue = ''
  if (msgCount >= 10) {
    const mediaRatio = mediaMsgs / msgCount
    const avgChars = totalChars / msgCount
    if (mediaRatio >= 0.35) {
      styleClue = `爱发图/表情包（占比 ${Math.round(mediaRatio * 100)}%）`
    } else if (avgChars >= 18) {
      styleClue = `平均每条 ${Math.round(avgChars)} 字（小作文选手）`
    } else if (totalChars > 0 && avgChars <= 5) {
      styleClue = `平均每条仅 ${Math.max(1, Math.round(avgChars))} 字（惜字如金）`
    }
  }

  const summaryText = [volumeClue, rhythmClue].filter(Boolean).join(' · ')
  return { volumeClue, rhythmClue, styleClue, summaryText }
}

/**
 * 构建关系网线索：近 30 天最常 @/回复 的群友
 */
export function buildRelationClue(store, groupId, userId, {
  selfId = '',
  windowDays = 30,
  nowSec = Math.floor(Date.now() / 1000)
} = {}) {
  if (!store || typeof store.read !== 'function') return ''
  const gid = Number(groupId)
  const uid = Number(userId)
  if (!Number.isSafeInteger(gid) || gid <= 0 || !Number.isSafeInteger(uid) || uid <= 0) return ''

  const fromAt = nowSec - windowDays * DAY_SEC
  const toAt = nowSec + 1
  const rows = store.read(
    `SELECT CASE WHEN user_id = ? THEN target_id ELSE user_id END AS peer_id,
            SUM(n) AS n
     FROM message_mentions
     WHERE group_id = ? AND occurred_at >= ? AND occurred_at < ?
       AND target_id > 0 AND kind IN ('at', 'reply')
       AND (user_id = ? OR target_id = ?)
       AND user_id != target_id
       AND ${notBotSql('user_id')} AND ${notBotSql('target_id')}
     GROUP BY peer_id
     ORDER BY n DESC, peer_id ASC
     LIMIT 5`,
    [uid, gid, fromAt, toAt, uid, uid]
  )

  const selfStr = String(selfId || '')
  const names = store.memberNames?.(gid) || new Map()
  for (const row of rows) {
    const peerId = String(row.peer_id)
    if (!peerId || peerId === selfStr) continue
    if ((Number(row.n) || 0) < 2) continue
    const peerName = names.get(Number(row.peer_id)) || names.get(peerId)
    if (peerName && String(peerName) !== peerId) {
      return `最近最常和「${peerName}」互动`
    }
  }
  return ''
}

/**
 * 构建高频口头禅线索（仅在开启正文留存时可用）
 */
export async function buildCatchphraseClue(store, groupId, userId, {
  config = null,
  nickname = '',
  windowDays = 30,
  nowSec = Math.floor(Date.now() / 1000)
} = {}) {
  if (!store || !config || !canWordCloud(config, groupId)) return ''
  const gid = Number(groupId)
  const uid = Number(userId)
  if (!Number.isSafeInteger(gid) || gid <= 0 || !Number.isSafeInteger(uid) || uid <= 0) return ''

  try {
    const result = await buildWordCloud(store, gid, {
      start: nowSec - windowDays * DAY_SEC,
      end: nowSec + 1,
      userId: uid,
      config,
      top: 8,
      minCount: 2
    })
    if (!result?.enabled || !Array.isArray(result.words) || !result.words.length) return ''

    const lowerNick = String(nickname || '').toLowerCase()
    const picked = result.words.find(w => {
      const text = String(w?.text || '').trim()
      if (!text) return false
      if (lowerNick && lowerNick.includes(text.toLowerCase())) return false
      return true
    })
    return picked ? `最近高频口头禅：「${picked.text}」` : ''
  } catch {
    return ''
  }
}

/**
 * 编排 5 轮渐进式线索计划（低辨识度 -> 高辨识度，去重）
 */
export async function buildHintPlan({
  store = null,
  groupId,
  member,
  avatarColor = '',
  config = null,
  selfId = '',
  windowDays = 30,
  nowSec = Math.floor(Date.now() / 1000),
  rng = Math.random
} = {}) {
  let role = member?.role || ''
  let title = member?.title || ''

  if (store && (!role || !title)) {
    try {
      const row = store.read(
        'SELECT latest_role, latest_title FROM group_members WHERE group_id = ? AND user_id = ?',
        [Number(groupId), Number(member?.userId)]
      )[0]
      if (!role && row?.latest_role) role = row.latest_role
      if (!title && row?.latest_title) title = row.latest_title
    } catch {}
  }

  const profileClues = buildProfileClues({
    joinTime: member?.joinTime,
    avatarCount: member?.avatarCount,
    avatarAgeSec: member?.avatarAgeSec,
    role,
    title
  }, { nowSec })

  let activity = { volumeClue: '', rhythmClue: '', styleClue: '', summaryText: '' }
  try {
    activity = buildActivityAndStyleClues(store, groupId, member?.userId, { windowDays, nowSec })
  } catch {}

  let relationClue = ''
  try {
    relationClue = buildRelationClue(store, groupId, member?.userId, { selfId, windowDays, nowSec })
  } catch {}

  const catchphraseClue = await buildCatchphraseClue(store, groupId, member?.userId, {
    config,
    nickname: member?.nickname,
    windowDays,
    nowSec
  })

  const nameClues = buildNameClues(member?.nickname, rng)

  const used = new Set()
  const take = (...candidates) => {
    for (const c of candidates) {
      if (c && !used.has(c)) {
        used.add(c)
        return c
      }
    }
    return ''
  }

  const shuffledProfile = shuffleWithRng(profileClues, rng)
  const shuffledBehavior = shuffleWithRng(
    [activity.volumeClue, activity.rhythmClue, activity.styleClue].filter(Boolean),
    rng
  )

  const step1Parts = [
    take(avatarColor),
    take(...shuffledProfile, ...shuffledBehavior)
  ].filter(Boolean)

  const step2Parts = [
    take(...shuffledBehavior),
    take(...shuffledBehavior, ...shuffledProfile)
  ].filter(Boolean)

  const step3Pool = shuffleWithRng(
    [relationClue, catchphraseClue, ...shuffledBehavior, ...shuffledProfile].filter(Boolean),
    rng
  )
  const step3Parts = [
    take(...step3Pool),
    take(...step3Pool)
  ].filter(Boolean)

  const step4Parts = [
    take(nameClues.light),
    take(relationClue, catchphraseClue, activity.styleClue, ...shuffledProfile, ...shuffledBehavior)
  ].filter(Boolean)

  const step5Parts = [
    take(nameClues.strong),
    take(catchphraseClue, relationClue, activity.volumeClue, ...shuffledProfile)
  ].filter(Boolean)
  if (!step5Parts.length && activity.volumeClue) {
    step5Parts.push(activity.volumeClue)
  }

  const rawSteps = [
    { parts: step1Parts, withMosaic: false },
    { parts: step2Parts, withMosaic: false },
    { parts: step3Parts, withMosaic: false },
    { parts: step4Parts, withMosaic: true },
    { parts: step5Parts, withMosaic: false }
  ]

  return rawSteps.map(step => ({
    text: step.parts.join(' · '),
    withMosaic: step.withMosaic
  }))
}

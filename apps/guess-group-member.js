/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-28 22:07:05
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-19 17:41:17
 * @FilePath: /kh-plugin/apps/guess-group-member.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import cfg from '../../../lib/config/config.js'
import { setMsgEmojiLike, recallMessage, mentionedUserId } from '../utils/message.js'
import { isDivingGroup } from '../utils/group-policy.js'
import { getSharp } from '../utils/sharp-loader.js'
import { downloadAvatarWithMeta } from '../utils/resolve-images.js'
import { config } from '../components/runtime.js'
import { getHistoryDetailed } from '../components/storage.js'
import { currentRecorder } from '../services/message-stats/listener.js'
import { isExcludedUin } from '../services/message-stats/bots.js'
import {
  MIN_DB_CANDIDATES,
  RECENT_AVOID_MAX,
  selectDbCandidates,
  analyzeAvatarHistory,
  isDefaultAvatarLastModified,
  computeCandidateWeight,
  filterRecentAnswers,
  weightedOrder
} from '../services/guess-member-pool.js'
import { MAX_HINTS, buildHintPlan } from '../services/guess-member-hints.js'
import { decodeRedisUid } from '../utils/uid-encoder.js'
import { log } from '../utils/logger.js'
import {
  renderCrop,
  renderMosaic,
  renderReveal,
  describeAvatarColor,
  cropBounds,
  randomCropCenter
} from '../render/guess-group-member-renderer.js'

const CANDIDATE_LIMIT = 30
const INITIAL_CROP_SIDE = 50
const GAME_TTL_MS = 3 * 60 * 60 * 1000 // 3 小时
const CORRECT_EMOJI = 144 // 🎉 礼花
const WRONG_EMOJI = 123 // no
const activeGames = new Map()
const recentAnswers = new Map()

function rememberAnswer(groupId, userId) {
  const key = String(groupId || '')
  const uid = String(userId || '')
  if (!key || !uid) return
  const list = recentAnswers.get(key) || []
  list.push(uid)
  if (list.length > RECENT_AVOID_MAX * 2) {
    list.splice(0, list.length - RECENT_AVOID_MAX * 2)
  }
  recentAnswers.set(key, list)
}

function getStatsStore(groupId) {
  const recorder = currentRecorder()
  const gid = Number(groupId)
  if (
    !recorder ||
    recorder.phase !== '就绪' ||
    !recorder.store ||
    !config.messageStatsEnabled ||
    (Number.isSafeInteger(gid) && config.messageStatsExcludeGroups?.includes(gid))
  ) {
    return null
  }
  return recorder.store
}

async function recentSpeakers(groupId, selfId, memberSet) {
  const prefix = `${config.redisPrefix}:${groupId}:`
  const keys = await redis.keys(`${prefix}*`)
  const speakers = []
  for (const key of keys) {
    try {
      const history = JSON.parse(await redis.get(key) || '[]')
      const record = history.at(-1)
      const userId = String(record?.user_id || decodeRedisUid(key.slice(prefix.length)))
      if (!record?.last_sent_time || record.is_robot || userId === String(selfId || '') || isExcludedUin(userId))
        continue
      if (memberSet && !memberSet.has(userId))
        continue
      const rawTime = Number(record.last_sent_time)
      const lastSentAt = rawTime > 1e12 ? Math.floor(rawTime / 1000) : rawTime
      speakers.push({
        userId,
        lastSentTime: rawTime,
        lastSentAt,
        nickname: record.card || record.nickname || userId,
        history,
        source: 'redis'
      })
    } catch (error) {
      log.w(`[猜群友] 跳过无效活跃记录 ${key}：${error?.message || error}`)
    }
  }
  return speakers.sort((a, b) => b.lastSentTime - a.lastSentTime).slice(0, CANDIDATE_LIMIT)
}

async function buildCandidatePool(groupId, selfId, memberSet) {
  const nowMs = Date.now()
  const nowSec = Math.floor(nowMs / 1000)
  let pool = []

  const store = getStatsStore(groupId)
  if (store) {
    try {
      const dbCandidates = selectDbCandidates(store, groupId, { selfId, memberSet, nowSec })
      if (dbCandidates.length >= MIN_DB_CANDIDATES) {
        pool = dbCandidates
      }
    } catch (err) {
      log.w(`[猜群友] 查询发言统计库失败，回退 Redis 活跃记录：${err?.message || err}`)
    }
  }

  if (!pool.length) {
    pool = await recentSpeakers(groupId, selfId, memberSet)
  }
  if (!pool.length) return []

  const enriched = await Promise.all(pool.map(async member => {
    let history = member.history
    if (!history) {
      try {
        history = (await getHistoryDetailed(redis, config, groupId, member.userId))?.history || []
      } catch {
        history = []
      }
    }
    const { isDefaultAvatar, avatarAgeSec, avatarCount, joinTime, role, title } = analyzeAvatarHistory(history, nowMs)
    const latest = history.at(-1)
    const nickname = (member.nickname === member.userId && (latest?.card || latest?.nickname))
      ? (latest.card || latest.nickname)
      : member.nickname
    const { history: _dropHistory, ...rest } = member
    return { ...rest, nickname, isDefaultAvatar, avatarAgeSec, avatarCount, joinTime, role, title }
  }))

  const nonDefault = enriched.filter(member => !member.isDefaultAvatar)
  const effectivePool = nonDefault.length ? nonDefault : enriched
  const deduplicated = filterRecentAnswers(effectivePool, recentAnswers.get(String(groupId || '')))
  const preferredIds = new Set(deduplicated.map(member => member.userId))
  const fallbackTail = effectivePool.filter(member => !preferredIds.has(member.userId))
  const orderWithWeight = list => weightedOrder(list.map(member => ({
    ...member,
    weight: computeCandidateWeight(member, { nowSec })
  })))
  return [...orderWithWeight(deduplicated), ...orderWithWeight(fallbackTail)]
}

async function createGame(groupId, selfId, memberSet) {
  const candidates = await buildCandidatePool(groupId, selfId, memberSet)
  if (!candidates.length) throw new Error('who_are_you 中没有可用的近期发言记录')
  const sharp = await getSharp()
  // 个别头像下载可能暂时失败或为默认头像，换候选继续尝试。
  let lastError
  for (const member of candidates) {
    try {
      const { buffer: avatar, lastModified } = await downloadAvatarWithMeta(member.userId)
      if (isDefaultAvatarLastModified(lastModified)) {
        log.d(`[猜群友] 跳过默认头像候选 ${member.userId} (${lastModified})`)
        continue
      }
      const meta = await sharp(avatar).pipelineColourspace('srgb').metadata()
      const imageWidth = meta.width || 0
      const imageHeight = meta.height || 0
      if (!imageWidth || !imageHeight) throw new Error('头像尺寸无效')
      const cropSide = Math.min(INITIAL_CROP_SIDE, imageWidth, imageHeight)
      const { centerX, centerY } = randomCropCenter(imageWidth, imageHeight, cropSide)
      const game = {
        member,
        avatar,
        imageWidth,
        imageHeight,
        centerX,
        centerY,
        cropSide,
        initialCropSide: cropSide,
        hints: 0,
        hintPlan: null,
        shownImages: [],
        shownHints: []
      }
      game.shownBounds = [cropBounds(game)]
      rememberAnswer(groupId, member.userId)
      return game
    } catch (error) { lastError = error }
  }
  throw new Error(`近期群友头像均无法使用：${lastError?.message || '未知错误'}`)
}

function growCrop(game) {
  const fullSide = Math.max(game.imageWidth, game.imageHeight)
  const initialSide = game.initialCropSide || Math.min(INITIAL_CROP_SIDE, game.imageWidth, game.imageHeight)
  const nextStep = game.hints + 1
  if (nextStep >= MAX_HINTS || initialSide >= fullSide) {
    game.cropSide = fullSide
  } else {
    const ratio = Math.pow(fullSide / initialSide, nextStep / MAX_HINTS)
    game.cropSide = Math.min(fullSide, Math.round(initialSide * ratio))
  }
  // 每次提示均使用新的随机点位，尺寸按 5 轮进度增长至完整头像。
  Object.assign(game, randomCropCenter(game.imageWidth, game.imageHeight, game.cropSide))
  game.hints = nextStep
  return game.cropSide >= fullSide
}

function prune() {
  for (const [id, game] of activeGames) {
    if (game.expiresAt <= Date.now()) activeGames.delete(id)
  }
}
/** 发送结果中的全部消息 ID：兼容单值与数组 */
function sentMessageIds(result) {
  const raw = result?.message_id
  const list = Array.isArray(raw) ? raw : [raw]
  return list
    .filter(id => id !== undefined && id !== null && id !== '')
    .map(String)
}
/** 发送结果中的消息 ID：TRSS 多段发送时可能返回数组 */
function sentMessageId(result) {
  return sentMessageIds(result)[0] ?? null
}
function saveGame(result, game, groupId) {
  const messageIds = sentMessageIds(result)
  if (!messageIds.length) return false
  prune()
  activeGames.set(
    messageIds[0],
    {
      ...game, groupId: String(groupId || ''),
      messageIds,
      // Miao-Yunzai(icqq / ws-plugin) 的引用只给 seq，留存以便比对
      seq: result?.seq ?? null,
      expiresAt: Date.now() + GAME_TTL_MS
    })
  return true
}
async function recallGameMessages(e, game, fallbackId) {
  const ids = new Set()
  if (fallbackId !== undefined && fallbackId !== null && fallbackId !== '') {
    ids.add(String(fallbackId))
  }
  const stored = game?.messageIds
  if (Array.isArray(stored)) {
    for (const id of stored) {
      if (id !== undefined && id !== null && id !== '') ids.add(String(id))
    }
  }
  for (const id of ids) {
    activeGames.delete(id)
    await recallMessage(e, id)
  }
}
function gameById(id, groupId) {
  if (id === undefined || id === null || id === '') return null
  const game = activeGames.get(String(id))
  return game?.groupId === String(groupId || '') ? game : null
}
/** 从事件中收集引用信息，兼容 TRSS(e.reply_id) 与 Miao-Yunzai(e.source) */
function replyInfo(e) {
  const ids = []
  if (e?.reply_id != null) ids.push(e.reply_id)
  const seg = Array.isArray(e?.message) ? e.message.find(i => i?.type === 'reply') : null
  if (seg) ids.push(seg.id ?? seg.data?.id)
  const source = e?.source
  if (source) ids.push(source.message_id, source.id)
  return {
    has: Boolean(e?.reply_id != null || seg || source),
    ids: ids.filter(id => id !== undefined && id !== null && id !== ''),
    source
  }
}
/** 获取被引用的原消息（失败返回 null） */
async function fetchQuoted(e, source) {
  try {
    if (typeof e.getReply === 'function') {
      const msg = await e.getReply()
      if (msg) return Array.isArray(msg) ? msg[0] : msg
    }
  } catch {}
  try {
    if (source?.seq != null && typeof e.group?.getChatHistory === 'function')
      return (await e.group.getChatHistory(source.seq, 1))?.pop() || null
  } catch {}
  return null
}
function quotedSenderId(msg) {
  return String(msg?.sender?.user_id ?? msg?.user_id ?? '')
}
/**
 * 找到被引用的本局题图。
 * 先精确匹配消息 ID；不同框架/协议端的 ID 可能对不上，
 * 此时只要被引用的是 Bot 自己的消息，就按 seq 或本群最新一局兜底。
 */
async function findReferencedGame(e) {
  prune()
  const info = replyInfo(e)
  if (!info.has) return null
  for (const id of info.ids) {
    const game = gameById(id, e.group_id)
    if (game) return game
  }
  const latest = latestGame(e.group_id)
  if (!latest) return null

  const selfId = String(e.self_id ?? e.bot?.uin ?? '')
  let fromBot = info.source?.user_id != null ? String(info.source.user_id) === selfId : null
  let seq = info.source?.seq ?? null
  if (fromBot === null) {
    const quoted = await fetchQuoted(e, info.source)
    if (!quoted) return null
    for (const id of [quoted.message_id, quoted.id]) {
      const game = gameById(id, e.group_id)
      if (game) return game
    }
    fromBot = quotedSenderId(quoted) === selfId
    seq ??= quoted.seq ?? quoted.message_seq ?? null
  }
  if (!fromBot) return null
  if (seq != null) {
    for (const game of activeGames.values()) {
      if (game.groupId === String(e.group_id || '') && game.seq != null && String(game.seq) === String(seq))
        return game
    }
  }
  log.d(`[猜群友] 引用消息 ID 未命中（${info.ids.join(',') || '无'}），回退到本群最新一局`)
  return latest.game
}
function latestGame(groupId) {
  prune()
  // Map 按插入顺序遍历，最后匹配到的即最新（消息 ID 不一定是数字）
  let found = null
  for (const [messageId, game] of activeGames) {
    if (game.groupId === String(groupId || '')) found = { messageId, game }
  }
  return found
}
function latestMessageForGame(game) {
  return [...activeGames.entries()]
    .filter(([, current]) =>
      current === game ||
      (current.member.userId === game.member.userId &&
        current.groupId === game.groupId &&
        current.expiresAt === game.expiresAt)
    )
    .at(-1)?.[0]
}
function clearGame(game) {
  for (const [id, current] of activeGames) {
    if (
      current === game ||
      (current.member.userId === game.member.userId &&
        current.groupId === game.groupId &&
        current.expiresAt === game.expiresAt)
    ) {
      activeGames.delete(id)
    }
  }
}

function getGroupBotAliases(e) {
  const aliases = new Set()
  const sources = []
  try {
    sources.push(cfg.getGroup?.(e?.self_id, e?.group_id)?.botAlias)
  } catch {}
  try {
    // 兼容仅接受 group_id 单参数的 Yunzai 分支
    if (e?.group_id !== undefined) sources.push(cfg.getGroup?.(e.group_id)?.botAlias)
  } catch {}
  for (const source of sources) {
    for (const item of Array.isArray(source) ? source : [source]) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (trimmed) aliases.add(trimmed)
    }
  }
  return [...aliases].sort((a, b) => b.length - a.length)
}

function normalizeTextPrefix(text) {
  let result = String(text || '').trim()
  if (cfg?.bot?.['/→#']) result = result.replace(/^\/\s*/, '#')
  return result.replace(/^[＃井]\s*/, '#').trim()
}

function normalizeReferencedMsg(e) {
  let text = normalizeTextPrefix(e?.msg)
  if (text && !e?.hasAlias) {
    for (const alias of getGroupBotAliases(e)) {
      if (text.startsWith(alias)) {
        text = normalizeTextPrefix(text.slice(alias.length))
        break
      }
    }
  }
  return text
}

export class GuessGroupMember extends plugin {
  constructor() {
    super({
      name: 'kh插件-猜群友',
      dsc: 'kh插件 猜群友',
      event: 'message.group',
      priority: 5000,
      rule: [
        {
          reg: '^#猜群友$',
          fnc: 'startGame'
        },
        {
          reg: '^[\\s\\S]*$',
          fnc: 'handleReply',
          log: false
        }
      ]
    })
  }

  async startGame(e) {
    if (isDivingGroup(e)) return false
    if (!e.group_id) return false
    try {
      let memberSet
      try {
        const memberMap = await e.group.getMemberMap()
        memberSet = new Set([...memberMap.keys()].map(String))
      } catch (err) {
        log.w('[猜群友] 获取群成员列表失败，将不过滤已退群成员', err)
      }
      const game = await createGame(e.group_id, e.self_id, memberSet)
      const initialBuf = await renderCrop(game)
      game.shownImages = [initialBuf]
      const result = await e.reply(segment.image(initialBuf))
      if (!saveGame(result, game, e.group_id))
        log.w('[猜群友] 未取得题图消息 ID')
    } catch (error) {
      log.e('[猜群友] 出题失败', error)
      await e.reply(`无法出题：${error.message}`)
    }
    return true
  }

  async handleReply(e) {
    if (!replyInfo(e).has) return false
    // 本群没有进行中的对局时不做任何解析
    if (!latestGame(e.group_id)) return false

    const text = normalizeReferencedMsg(e)
    let action = null
    if (/^#?\s*(?:揭晓|答案|放弃)$/.test(text)) action = 'reveal'
    else if (/^#?\s*提示$/.test(text)) action = 'hint'
    // 避免拦截引用题图时附带的其他 # 指令（仅空白或单个 # 允许走猜人）
    else if ((!text.startsWith('#') || text === '#') && mentionedUserId(e)) action = 'answer'
    if (!action) return false

    const game = await findReferencedGame(e)
    if (!game) return false
    if (action === 'reveal') return this.revealGame(e, game)
    return action === 'hint' ? this.hintGame(e, game) : this.answerGame(e, game)
  }

  async revealGame(e, existingGame = null) {
    const game = existingGame || await findReferencedGame(e)
    if (!game) return false
    if (isDivingGroup(e)) return false
    const oldMessageId = latestMessageForGame(game)
    const oldEntry = oldMessageId ? activeGames.get(String(oldMessageId)) : game
    await e.reply(['答案是 ', segment.at(game.member.userId), ` ${game.member.nickname}`, segment.image(await renderReveal(game))])
    clearGame(game)
    await recallGameMessages(e, oldEntry, oldMessageId)
    return true
  }

  async hintGame(e, existingGame = null) {
    // 必须引用仍在进行中的本局题图
    const game = existingGame || await findReferencedGame(e)
    if (!game)
      return false
    if (isDivingGroup(e))
      return false
    const isAlreadyFull = game.cropSide >= Math.max(game.imageWidth, game.imageHeight)
    // 完整头像再次被引用提示时，直接揭晓并结束，避免无意义重复发图。
    if (isAlreadyFull) {
      return this.revealGame(e, game)
    }

    if (!game.hintPlan) {
      try {
        const avatarColor = await describeAvatarColor(game.avatar)
        game.hintPlan = await buildHintPlan({
          store: getStatsStore(e.group_id),
          groupId: e.group_id,
          member: game.member,
          avatarColor,
          config,
          selfId: e.self_id
        })
      } catch (err) {
        log.w(`[猜群友] 生成渐进提示失败：${err?.message || err}`)
        game.hintPlan = []
      }
    }

    const oldMessageId = latestMessageForGame(game)
    const oldEntry = oldMessageId ? activeGames.get(String(oldMessageId)) : game
    const isNowFull = growCrop(game)
    game.shownBounds = [...game.shownBounds, cropBounds(game)]
    const stepIndex = isNowFull ? MAX_HINTS - 1 : Math.min(game.hints - 1, MAX_HINTS - 1)
    const step = game.hintPlan[stepIndex] || { text: '', withMosaic: false }
    const useMosaic = Boolean(step.withMosaic && !isNowFull)
    const cropBuf = await renderCrop(game)
    const newImages = [cropBuf]
    if (useMosaic) {
      newImages.push(await renderMosaic(game))
    }
    game.shownImages = [...(game.shownImages || []), ...newImages]

    const parts = []
    if (useMosaic) parts.push('附打码头像')
    if (step.text) parts.push(step.text)
    const stepText = parts.join(' · ')
    if (stepText) {
      game.shownHints = [...(game.shownHints || []), stepText]
    }
    const shownHints = game.shownHints || []
    const hintIndex = Math.min(game.hints, MAX_HINTS)
    const suffix = isNowFull ? '（再次回复「提示」或「揭晓」公布答案）' : ''
    let caption = ''
    if (shownHints.length === 1) {
      caption = `💡 提示 ${hintIndex}/${MAX_HINTS}：${shownHints[0]}${suffix}`
    } else if (shownHints.length > 1) {
      caption = `💡 提示 ${hintIndex}/${MAX_HINTS}${suffix}：\n${shownHints.map((line, i) => `${i + 1}. ${line}`).join('\n')}`
    } else if (suffix) {
      caption = `💡 提示 ${hintIndex}/${MAX_HINTS}${suffix}`
    }
    const imageSegments = game.shownImages.map(buf => segment.image(buf))
    const replyContent = caption ? [...imageSegments, `\n${caption}`] : imageSegments

    const result = await e.reply(replyContent)
    if (saveGame(result, game, e.group_id)) {
      await recallGameMessages(e, oldEntry, oldMessageId)
    } else {
      log.w('[猜群友] 未取得提示图消息 ID')
    }
    return true
  }

  async answerGame(e, existingGame = null) {
    const targetId = mentionedUserId(e)
    if (!targetId) return false
    const game = existingGame || await findReferencedGame(e)
    if (!game) return false
    if (isDivingGroup(e)) return false
    if (targetId === game.member.userId) {
      const reacted = await setMsgEmojiLike(e, CORRECT_EMOJI)
      if (!reacted) {
        const fallback = await e.reply('🎉 猜对啦！')
        setTimeout(() => recallMessage(e, fallback?.message_id), 5000)
      }
      await e.reply([`🎉 猜对啦！是 ${game.member.nickname}`, segment.image(await renderReveal(game))])
      clearGame(game)
    } else {
      const reacted = await setMsgEmojiLike(e, 174)
      if (!reacted) {
        const fallback = await e.reply('❌ 猜错了~')
        setTimeout(() => recallMessage(e, fallback?.message_id), 5000)
      }
    }
    return true
  }
}
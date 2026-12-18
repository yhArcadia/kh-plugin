/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-28 22:07:05
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-18 18:59:01
 * @FilePath: /kh-plugin/apps/guess-group-member.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import cfg from '../../../lib/config/config.js'
import { setMsgEmojiLike, recallMessage, mentionedUserId } from '../utils/message.js'
import { isDivingGroup } from '../utils/group-policy.js'
import { getSharp } from '../utils/sharp-loader.js'
import { downloadAvatar } from '../utils/resolve-images.js'
import { config } from '../components/runtime.js'
import { decodeRedisUid } from '../utils/uid-encoder.js'
import { log } from '../utils/logger.js'
import { renderCrop, renderReveal, cropBounds, randomCropCenter } from '../render/guess-group-member-renderer.js'

const CANDIDATE_LIMIT = 30
const INITIAL_CROP_SIDE = 50
const HINT_GROWTH = 1.55
const GAME_TTL_MS = 3 * 60 * 60 * 1000 // 3 小时
const CORRECT_EMOJI = 144 // 🎉 礼花
const WRONG_EMOJI = 123 // no
const activeGames = new Map()

async function recentSpeakers(groupId, selfId, memberSet) {
  const prefix = `${config.redisPrefix}:${groupId}:`
  const keys = await redis.keys(`${prefix}*`)
  const speakers = []
  for (const key of keys) {
    try {
      const history = JSON.parse(await redis.get(key) || '[]')
      const record = history.at(-1)
      const userId = String(record?.user_id || decodeRedisUid(key.slice(prefix.length)))
      if (!record?.last_sent_time || record.is_robot || userId === String(selfId || ''))
        continue
      if (memberSet && !memberSet.has(userId))
        continue
      speakers.push({
        userId,
        lastSentTime: Number(record.last_sent_time),
        nickname: record.card || record.nickname || userId
      })
    } catch (error) {
      log.w(`[猜群友] 跳过无效活跃记录 ${key}：${error?.message || error}`)
    }
  }
  return speakers.sort((a, b) => b.lastSentTime - a.lastSentTime).slice(0, CANDIDATE_LIMIT)
}

async function createGame(groupId, selfId, memberSet) {
  const pool = await recentSpeakers(groupId, selfId, memberSet)
  if (!pool.length) throw new Error('who_are_you 中没有可用的近期发言记录')
  const sharp = await getSharp()
  // 个别头像下载可能暂时失败，换候选继续尝试。
  const candidates = [...pool].sort(() => Math.random() - 0.5)
  let lastError
  for (const member of candidates) {
    try {
      const avatar = await downloadAvatar(member.userId)
      const meta = await sharp(avatar).pipelineColourspace('srgb').metadata()
      const imageWidth = meta.width || 0
      const imageHeight = meta.height || 0
      if (!imageWidth || !imageHeight) throw new Error('头像尺寸无效')
      const cropSide = Math.min(INITIAL_CROP_SIDE, imageWidth, imageHeight)
      const { centerX, centerY } = randomCropCenter(imageWidth, imageHeight, cropSide)
      const game = { member, avatar, imageWidth, imageHeight, centerX, centerY, cropSide, hints: 0 }
      game.shownBounds = [cropBounds(game)]
      return game
    } catch (error) { lastError = error }
  }
  throw new Error(`近期群友头像均无法使用：${lastError?.message || '未知错误'}`)
}

function growCrop(game) {
  game.cropSide = Math.min(Math.max(game.imageWidth, game.imageHeight), game.cropSide * HINT_GROWTH)
  // 每次提示均使用新的随机点位，尺寸仍按既定倍率增长。
  Object.assign(game, randomCropCenter(game.imageWidth, game.imageHeight, game.cropSide))
  game.hints += 1
  return game.cropSide >= Math.max(game.imageWidth, game.imageHeight)
}

function prune() {
  for (const [id, game] of activeGames) {
    if (game.expiresAt <= Date.now()) activeGames.delete(id)
  }
}
/** 发送结果中的消息 ID：TRSS 多段发送时可能返回数组 */
function sentMessageId(result) {
  const id = result?.message_id
  return Array.isArray(id) ? id[0] : id
}
function saveGame(result, game, groupId) {
  const messageId = sentMessageId(result)
  if (messageId === undefined || messageId === null || messageId === '') return false
  prune()
  activeGames.set(
    String(messageId),
    {
      ...game, groupId: String(groupId || ''),
      // Miao-Yunzai(icqq / ws-plugin) 的引用只给 seq，留存以便比对
      seq: result?.seq ?? null,
      expiresAt: Date.now() + GAME_TTL_MS
    })
  return true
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
      const result = await e.reply(segment.image(await renderCrop(game)))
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
    if (/^#?\s*提示$/.test(text)) action = 'hint'
    // 避免拦截引用题图时附带的其他 # 指令（仅空白或单个 # 允许走猜人）
    else if ((!text.startsWith('#') || text === '#') && mentionedUserId(e)) action = 'answer'
    if (!action) return false

    const game = await findReferencedGame(e)
    if (!game) return false
    return action === 'hint' ? this.hintGame(e, game) : this.answerGame(e, game)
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
      await e.reply(['答案是 ', segment.at(game.member.userId), ` ${game.member.nickname}`])
      clearGame(game)
      return true
    }
    const oldMessageId = latestMessageForGame(game)
    growCrop(game)
    game.shownBounds = [...game.shownBounds, cropBounds(game)]
    const result = await e.reply(segment.image(await renderCrop(game)))
    if (saveGame(result, game, e.group_id)) {
      if (oldMessageId) {
        activeGames.delete(String(oldMessageId))
        await recallMessage(e, oldMessageId)
      }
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
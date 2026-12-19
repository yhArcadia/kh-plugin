/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-18 20:52:34
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-19 22:10:57
 * @FilePath: /kh-plugin/tests/guess-member-pool.test.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openStore } from '../services/message-stats/store.js'
import { normalizeGroupMessage } from '../services/message-stats/event.js'
import { addBotAccounts, __setBotsFileForTests, __resetBotsCacheForTests } from '../services/message-stats/bots.js'
import { __setFulltextEnabledForTests, __resetFulltextForTests } from '../services/message-stats/fulltext.js'
import {
  DEFAULT_AVATAR_HEADTIME,
  selectDbCandidates,
  analyzeAvatarHistory,
  isDefaultAvatarLastModified,
  computeCandidateWeight,
  filterRecentAnswers,
  weightedOrder
} from '../services/guess-member/pool.js'
import {
  MAX_HINTS,
  buildNameClues,
  buildProfileClues,
  buildActivityAndStyleClues,
  buildRelationClue,
  buildCatchphraseClue,
  buildHintPlan
} from '../services/guess-member/hints.js'
import { renderMosaic, describeAvatarColor } from '../services/guess-member/renderer.js'
import { getSharp } from '../utils/sharp-loader.js'

const statsConfig = {
  messageStatsEnabled: true,
  messageStatsExcludeGroups: [],
  userBlacklist: [],
  messageStatsRetainText: false,
  messageStatsTextRetentionDays: 30,
  messageStatsTextPerUser: 100,
  messageStatsRollup: false,
  messageStatsHourlyDays: 7
}

function makeRow(groupId, userId, occurredAt, msgSeq, {
  nickname = `昵称${userId}`,
  selfId = 10000,
  message = [{ type: 'text', text: 'hello' }],
  role = 'member',
  title = ''
} = {}) {
  return normalizeGroupMessage({
    message_type: 'group',
    group_id: groupId,
    user_id: userId,
    self_id: selfId,
    time: occurredAt,
    message_id: `${groupId}_${userId}_${msgSeq}`,
    message_seq: msgSeq,
    message,
    group_name: '测试群',
    sender: { nickname, card: '', role, title }
  }, statsConfig, () => true)
}

function createTempStore() {
  return openStore(DatabaseSync, ':memory:')
}

test('selectDbCandidates: 按 50% 活跃天数或 3% 发言占比筛选，并支持阶梯放宽', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-guess-bots-'))
  const botsFile = path.join(tmpDir, 'bots.json')
  __setBotsFileForTests(botsFile)
  addBotAccounts([{ id: 77777, name: '人机E' }], { by: 1 })

  const store = createTempStore()
  const gid = 90001
  const nowSec = 1766000000
  const day = 86400
  const rows = []
  let seq = 1

  // 制造本群 10 天有效记录（10001 每天发 5 条共 50 条）
  for (let d = 1; d <= 10; d++) {
    for (let k = 0; k < 5; k++) {
      rows.push(makeRow(gid, 10001, nowSec - d * day - k * 60, seq++, { nickname: '高活跃A' }))
    }
  }
  // 10002: 活跃 5 天 (>= 50% of 10 = 5) -> 应入选
  for (let d = 1; d <= 5; d++) {
    rows.push(makeRow(gid, 10002, nowSec - d * day - 10, seq++, { nickname: '常驻B' }))
  }
  // 10003: 仅活跃 1 天，但发了 5 条 (总消息约 100 条左右，占比 > 3%) -> 应靠发言占比入选
  for (let k = 0; k < 5; k++) {
    rows.push(makeRow(gid, 10003, nowSec - 1 * day - k * 10, seq++, { nickname: '爆发C' }))
  }
  // 10004: 活跃 3 天 (< 50%) 且仅 3 条 (< 3% of >100) -> 严格模式下不应入选
  for (let d = 1; d <= 3; d++) {
    rows.push(makeRow(gid, 10004, nowSec - d * day - 20, seq++, { nickname: '路人D' }))
  }
  // 10005, 10006, 10007: 更多低活跃成员用于把总消息拉到 >=105 且凑够阶梯放宽
  for (let d = 1; d <= 2; d++) {
    rows.push(makeRow(gid, 10005, nowSec - d * day - 30, seq++, { nickname: '低频E' }))
    rows.push(makeRow(gid, 10006, nowSec - d * day - 40, seq++, { nickname: '低频F' }))
  }
  // 10008: 活跃 6 天但已退群（不在 memberSet 中）
  for (let d = 1; d <= 6; d++) {
    rows.push(makeRow(gid, 10008, nowSec - d * day - 50, seq++, { nickname: '退群G' }))
  }
  // 77777: 人机名单，活跃 10 天
  for (let d = 1; d <= 10; d++) {
    rows.push(makeRow(gid, 77777, nowSec - d * day - 60, seq++, { nickname: '人机H' }))
  }
  // 3889000100: 官方机器人号段，活跃 10 天
  for (let d = 1; d <= 10; d++) {
    rows.push(makeRow(gid, 3889000100, nowSec - d * day - 70, seq++, { nickname: '官机I' }))
  }
  // 99999: 自身 selfId，活跃 10 天
  for (let d = 1; d <= 10; d++) {
    rows.push(makeRow(gid, 99999, nowSec - d * day - 80, seq++, { nickname: 'Bot自身' }))
  }
  // 用额外的高频合法群友把 10001 之外的合法池补到足够，验证 strictOnly=true 精确筛选
  for (let k = 0; k < 40; k++) {
    rows.push(makeRow(gid, 10001, nowSec - 2 * day - k * 5, seq++, { nickname: '高活跃A' }))
  }
  // 此时合法总消息 = 90(10001) + 5(10002) + 5(10003) + 3(10004) + 2(10005) + 2(10006) + 6(10008) = 113，3% ceil = 4
  store.write(rows, statsConfig)

  const memberSet = new Set(['10001', '10002', '10003', '10004', '10005', '10006', '77777', '3889000100', '99999'])

  const strict = selectDbCandidates(store, gid, {
    selfId: '99999',
    memberSet,
    strictOnly: true,
    nowSec
  })
  assert.deepEqual(strict.map(c => c.userId), ['10001', '10002', '10003'])

  // 非 strictOnly 时，由于严格池只有 3 人 (< 5)，应自动阶梯放宽补足 >= 5 人
  const relaxed = selectDbCandidates(store, gid, {
    selfId: '99999',
    memberSet,
    nowSec
  })
  assert.ok(relaxed.length >= 5, `Expected relaxed pool >= 5, got ${relaxed.length}`)
  assert.ok(!relaxed.some(c => ['10008', '77777', '3889000100', '99999'].includes(c.userId)))

  store.close()
  __setBotsFileForTests(null)
  __resetBotsCacheForTests()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

test('analyzeAvatarHistory 与 isDefaultAvatarLastModified: 识别默认头像、换头次数与群身份', () => {
  const nowMs = 1766000000_000
  assert.deepEqual(analyzeAvatarHistory([], nowMs), {
    isDefaultAvatar: false,
    avatarAgeSec: null,
    avatarCount: 0,
    joinTime: null,
    role: '',
    title: ''
  })

  const defaultOnly = analyzeAvatarHistory([
    { headtime: DEFAULT_AVATAR_HEADTIME, headtimeGMT: 'Mon, 01 Jan 1990 00:00:00 GMT', join_time: 1700000000, role: 'admin', title: '摸鱼' }
  ], nowMs)
  assert.deepEqual(defaultOnly, {
    isDefaultAvatar: true,
    avatarAgeSec: null,
    avatarCount: 0,
    joinTime: 1700000000,
    role: 'admin',
    title: '摸鱼'
  })

  const recentAvatar = analyzeAvatarHistory([
    { headtime: DEFAULT_AVATAR_HEADTIME },
    { headtime: nowMs - 86400_000 },
    { headtime: nowMs - 3600_000, join_time: 1700000000, role: 'owner', title: '群头衔' }
  ], nowMs)
  assert.deepEqual(recentAvatar, {
    isDefaultAvatar: false,
    avatarAgeSec: 3600,
    avatarCount: 2,
    joinTime: 1700000000,
    role: 'owner',
    title: '群头衔'
  })

  assert.equal(isDefaultAvatarLastModified('Mon, 01 Jan 1990 00:00:00 GMT'), true)
  assert.equal(isDefaultAvatarLastModified('Fri, 18 Dec 2026 10:00:00 GMT'), false)
  assert.equal(isDefaultAvatarLastModified(''), false)
})

test('computeCandidateWeight / filterRecentAnswers / weightedOrder 基础行为', () => {
  const nowSec = 1766000000
  const base = computeCandidateWeight({ msgCount: 100, lastSentAt: nowSec, avatarAgeSec: 30 * 86400 }, { nowSec })
  const newAvatar = computeCandidateWeight({ msgCount: 100, lastSentAt: nowSec, avatarAgeSec: 3600 }, { nowSec })
  assert.ok(Math.abs(newAvatar / base - 0.3) < 1e-6)

  const pool12 = Array.from({ length: 12 }, (_, i) => ({ userId: String(i + 1) }))
  const filtered = filterRecentAnswers(pool12, ['1', '2', '3', '4', '5', '6'], 5)
  assert.deepEqual(filtered.map(c => c.userId), ['1', '7', '8', '9', '10', '11', '12'])

  const perm = weightedOrder([{ userId: 'a', weight: 10 }, { userId: 'b', weight: 1 }])
  assert.equal(perm.length, 2)
})

test('renderMosaic 与 describeAvatarColor: 独立马赛克图与主色调提取', async () => {
  const sharp = await getSharp()
  const bluePng = await sharp({
    create: { width: 120, height: 120, channels: 3, background: { r: 40, g: 120, b: 230 } }
  }).png().toBuffer()
  const grayPng = await sharp({
    create: { width: 120, height: 120, channels: 3, background: { r: 50, g: 50, b: 50 } }
  }).png().toBuffer()

  const blueColor = await describeAvatarColor(bluePng)
  assert.match(blueColor, /蓝色系/)

  const grayColor = await describeAvatarColor(grayPng)
  assert.match(grayColor, /黑灰系|灰阶系/)

  const blueMosaic = await renderMosaic({ avatar: bluePng }, 10)
  const meta = await sharp(blueMosaic).metadata()
  assert.equal(meta.width, 360)
  assert.equal(meta.height, 360)

  // 用高频黑白条纹验证马赛克确实销毁了细节（首格 36x36 内部像素应高度一致而非保留条纹）
  const width = 120
  const height = 120
  const rawStripes = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const val = x % 2 === 0 ? 240 : 20
      const idx = (y * width + x) * 3
      rawStripes[idx] = val
      rawStripes[idx + 1] = val
      rawStripes[idx + 2] = val
    }
  }
  const stripedPng = await sharp(rawStripes, { raw: { width, height, channels: 3 } }).png().toBuffer()
  const mosaicBuf = await renderMosaic({ avatar: stripedPng }, 10)
  const { data: mosaicData, info: mosaicInfo } = await sharp(mosaicBuf).raw().toBuffer({ resolveWithObject: true })
  const pixelLuma = (x, y) => mosaicData[(y * mosaicInfo.width + x) * mosaicInfo.channels]
  const diffInsideFirstCell = Math.abs(pixelLuma(10, 10) - pixelLuma(11, 10))
  assert.ok(diffInsideFirstCell <= 5, `Expected pixelated mosaic interior to be uniform, got diff=${diffInsideFirstCell}`)
})

test('guess-member-hints: 名字、档案、发言风格、关系网、口头禅及 5 轮计划', async () => {
  __setFulltextEnabledForTests(true)
  const store = createTempStore()
  const gid = 90005
  const noonSec = Math.floor(Date.parse('2026-12-18T12:00:00+08:00') / 1000)
  const fulltextCfg = { ...statsConfig, messageStatsRetainText: true }

  const rows = []
  let seq = 1
  // 20001: 凌晨1点高频发图和口头禅，并频繁 @ 20002
  for (let d = 0; d < 3; d++) {
    const h1 = noonSec - d * 86400 - 11 * 3600
    for (let k = 0; k < 7; k++) {
      rows.push(normalizeGroupMessage({
        message_type: 'group',
        group_id: gid,
        user_id: 20001,
        self_id: 10000,
        time: h1 + k * 30,
        message_id: `m_${seq}`,
        message_seq: seq++,
        message: [
          { type: 'at', qq: '20002' },
          { type: 'image', url: 'https://example.com/a.png' },
          { type: 'text', text: ' 疯狂星期四 V我50' }
        ],
        group_name: '测试群',
        sender: { nickname: '渔火Arcadia', card: '', role: 'admin', title: '摸鱼王' }
      }, fulltextCfg, () => true))
    }
  }
  // 20002 的名字记录
  rows.push(makeRow(gid, 20002, noonSec - 3600, seq++, { nickname: '泡泡糖' }))
  store.write(rows, fulltextCfg)

  // 名字线索
  assert.deepEqual(buildNameClues('甲'), { light: '名字共 1 个字', strong: '' })
  const twoChar = buildNameClues('渔火', () => 0.1)
  assert.equal(twoChar.light, '名字共 2 个字')
  assert.match(twoChar.strong, /「渔？」/)
  const mixed = buildNameClues('渔火Arcadia!', () => 0.1)
  assert.match(mixed.light, /含英文、含符号/)
  assert.ok(mixed.strong.length > 0)

  // 档案线索
  const prof = buildProfileClues({
    joinTime: noonSec - 400 * 86400,
    avatarCount: 6,
    avatarAgeSec: 100 * 86400,
    role: 'admin',
    title: '摸鱼王'
  }, { nowSec: noonSec })
  assert.ok(prof.some(s => s.includes('老资历')))
  assert.ok(prof.some(s => s.includes('换过 6 次头像')))
  assert.ok(prof.some(s => s.includes('群管理')))
  assert.ok(prof.some(s => s.includes('3 字专属头衔')))

  // 发言量、作息与风格
  const act = buildActivityAndStyleClues(store, gid, 20001, { nowSec: noonSec + 3600 })
  assert.match(act.volumeClue, /近30天发言 21 条.*本群前 3/)
  assert.match(act.rhythmClue, /常在 1 点出没 · 夜猫子/)
  assert.match(act.styleClue, /爱发图\/表情包/)

  // 关系网线索
  const rel = buildRelationClue(store, gid, 20001, { selfId: '10000', nowSec: noonSec + 3600 })
  assert.equal(rel, '最近最常和「泡泡糖」互动')

  // 口头禅线索
  const catchphrase = await buildCatchphraseClue(store, gid, 20001, {
    config: fulltextCfg,
    nickname: '渔火Arcadia',
    nowSec: noonSec + 3600
  })
  assert.match(catchphrase, /最近高频口头禅：「.+」/)

  // 5 轮计划编排
  const plan = await buildHintPlan({
    store,
    groupId: gid,
    member: {
      userId: '20001',
      nickname: '渔火Arcadia',
      joinTime: noonSec - 400 * 86400,
      avatarCount: 6,
      avatarAgeSec: 10 * 86400,
      role: 'admin',
      title: '摸鱼王'
    },
    avatarColor: '头像主色调偏蓝色系',
    config: fulltextCfg,
    selfId: '10000',
    nowSec: noonSec + 3600
  })
  assert.equal(plan.length, MAX_HINTS)
  assert.equal(plan[2].withMosaic, false)
  assert.equal(plan[3].withMosaic, true)
  assert.equal(plan[0].withMosaic, false)
  assert.ok(plan.every(step => step.text.length > 0))
  assert.match(plan[0].text, /头像主色调偏蓝色系/)

  store.close()
  __resetFulltextForTests()
})

test('GuessGroupMember E2E: 5轮提示、倒数第二次附独立打码图、随时揭晓与 Redis 兜底', async () => {
  const redisStore = new Map()
  globalThis.redis = {
    keys: async prefix => {
      const clean = prefix.replace(/\*$/, '')
      return [...redisStore.keys()].filter(k => k.startsWith(clean))
    },
    get: async k => redisStore.get(k) ?? null,
    set: async (k, v) => { redisStore.set(k, v) },
    del: async k => { redisStore.delete(k) },
    exists: async k => (redisStore.has(k) ? 1 : 0)
  }
  globalThis.plugin = class Plugin {
    constructor(opts = {}) { Object.assign(this, opts) }
  }
  globalThis.segment = {
    image: buf => ({ type: 'image', buf }),
    at: qq => ({ type: 'at', qq })
  }
  globalThis.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, mark: () => {} }

  const prevCwd = process.cwd()
  const yunzaiRoot = path.resolve(import.meta.dirname, '../../..')
  process.chdir(yunzaiRoot)
  const { config } = await import('../components/runtime.js')
  const { configPaths } = await import('../components/config.js')
  const { encodeRedisUid } = await import('../utils/uid-encoder.js')
  const sharp = await getSharp()
  const fakePng = await sharp({
    create: { width: 640, height: 640, channels: 3, background: { r: 60, g: 130, b: 200 } }
  }).png().toBuffer()

  after(() => fs.unwatchFile(configPaths.userConfigPath))

  const store = createTempStore()
  const gid = 88001
  const nowSec = Math.floor(Date.now() / 1000)
  const rows = []
  let seq = 1
  for (const uid of [50001, 50002, 50003, 50004, 50005]) {
    for (let d = 0; d < 5; d++) {
      rows.push(makeRow(gid, uid, nowSec - d * 86400 - 300, seq++, { nickname: `测试成员${uid}` }))
    }
  }
  store.write(rows, statsConfig)

  const listenerKey = Symbol.for('kh-plugin.message-stats.listener')
  const prevRecorder = globalThis[listenerKey]
  globalThis[listenerKey] = { phase: '就绪', store }

  const origStatsEnabled = config.messageStatsEnabled
  const origExcludeGroups = config.messageStatsExcludeGroups
  config.messageStatsEnabled = true
  config.messageStatsExcludeGroups = []

  const origFetch = globalThis.fetch
  const requestedUrls = []
  globalThis.fetch = async url => {
    requestedUrls.push(String(url))
    const isDefault = !String(url).includes('nk=50005') && !String(url).includes('nk=60001')
    return new Response(fakePng, {
      status: 200,
      headers: {
        'content-type': 'image/png',
        'last-modified': isDefault ? 'Mon, 01 Jan 1990 00:00:00 GMT' : 'Fri, 18 Dec 2026 10:00:00 GMT'
      }
    })
  }

  try {
    const { GuessGroupMember } = await import('../apps/guess-group-member.js')
    const inst = new GuessGroupMember()

    const replies = []
    const recalledIds = []
    let latestMsgId = null
    const makeEvent = (extra = {}) => ({
      self_id: '10000',
      group_id: String(gid),
      user_id: '99999',
      message_id: '9001',
      bot: {
        sendApi: async (api, params) => {
          if (api === 'delete_msg') recalledIds.push(String(params?.message_id))
          return {}
        }
      },
      group: { getMemberMap: async () => new Map([['50001', {}], ['50002', {}], ['50003', {}], ['50004', {}], ['50005', {}]]) },
      reply: async content => {
        replies.push(content)
        latestMsgId = String(7000 + replies.length)
        return { message_id: latestMsgId }
      },
      ...extra
    })

    // 1) 开局：跳过 50001..50004 默认头像，选中 50005
    assert.equal(await inst.startGame(makeEvent({ msg: '#猜群友' })), true)
    assert.ok(requestedUrls.some(u => u.includes('nk=50005')))
    const expectedImages = [replies[0].buf]
    let prevCaption = ''

    // 2) 连续提示 5 轮到完整头像（每次都把之前的图和新图放在同一条消息里发送，第 4 轮额外附独立打码图，并撤回上一条）
    for (let step = 1; step <= 5; step++) {
      const prevMsgId = latestMsgId
      const recallCountBefore = recalledIds.length
      assert.equal(await inst.handleReply(makeEvent({
        reply_id: prevMsgId,
        atBot: true,
        msg: '提示'
      })), true)
      assert.ok(recalledIds.slice(recallCountBefore).includes(prevMsgId), `Step ${step} should recall ${prevMsgId}`)
      const currentReply = replies.at(-1)
      assert.ok(Array.isArray(currentReply), `Step ${step} should be multi-segment array`)
      const imageSegs = currentReply.filter(seg => seg && typeof seg === 'object' && seg.type === 'image')
      const addedCount = step === 4 ? 2 : 1
      assert.equal(imageSegs.length, expectedImages.length + addedCount, `Step ${step} should append ${addedCount} image(s)`)
      for (let i = 0; i < expectedImages.length; i++) {
        assert.equal(imageSegs[i].buf, expectedImages[i], `Step ${step} image ${i} should preserve previous image`)
      }
      for (let i = expectedImages.length; i < imageSegs.length; i++) {
        expectedImages.push(imageSegs[i].buf)
      }

      const caption = String(currentReply.at(-1))
      assert.match(caption, new RegExp(`💡 提示 ${step}/5`))
      if (step === 1) {
        prevCaption = caption.replace(/^[\s\S]*?💡 提示 1\/5：/, '')
      } else {
        assert.ok(caption.includes(prevCaption), `Step ${step} should retain previous clue text`)
      }
      if (step === 4) {
        const meta = await sharp(imageSegs.at(-1).buf).metadata()
        assert.equal(meta.width, 360)
        assert.equal(meta.height, 360)
        assert.match(caption, /附打码头像/)
      }
      if (step === 5) {
        assert.match(caption, /再次回复「提示」或「揭晓」公布答案/)
      }
    }
    assert.equal(expectedImages.length, 7)

    // 3) 第 6 次提示应自动揭晓并结束本局
    assert.equal(await inst.handleReply(makeEvent({
      reply_id: latestMsgId,
      atBot: true,
      msg: '提示'
    })), true)
    const autoReveal = replies.at(-1)
    assert.ok(Array.isArray(autoReveal) && autoReveal[0] === '答案是 ')
    assert.equal(autoReveal[1].qq, '50005')
    // 游戏已结束，再次引用应返回 false
    assert.equal(await inst.handleReply(makeEvent({
      reply_id: latestMsgId,
      atBot: true,
      msg: '提示'
    })), false)

    // 4) 随时直接揭晓（0 次提示时回复 揭晓 / 答案 / 放弃）
    for (const cmd of ['揭晓', '#答案', '放弃']) {
      assert.equal(await inst.startGame(makeEvent({ msg: '#猜群友' })), true)
      assert.equal(await inst.handleReply(makeEvent({
        reply_id: latestMsgId,
        atBot: true,
        msg: cmd
      })), true)
      const revealMsg = replies.at(-1)
      assert.ok(Array.isArray(revealMsg) && revealMsg[0] === '答案是 ')
      assert.equal(revealMsg[1].qq, '50005')
      // 揭晓后本局已清理
      assert.equal(await inst.handleReply(makeEvent({
        reply_id: latestMsgId,
        atBot: true,
        msg: '揭晓'
      })), false)
    }

    // 5) 无 DB 数据群兜底 Redis recentSpeakers
    const gid2 = 88002
    redisStore.set(`${config.redisPrefix}:${gid2}:${encodeRedisUid('60001')}`, JSON.stringify([
      { user_id: '60001', last_sent_time: nowSec, nickname: 'Redis群友', is_robot: false }
    ]))
    const replies2 = []
    assert.equal(await inst.startGame({
      self_id: '10000',
      group_id: String(gid2),
      user_id: '99999',
      msg: '#猜群友',
      group: { getMemberMap: async () => new Map([['60001', {}]]) },
      reply: async content => { replies2.push(content); return { message_id: '8001' } }
    }), true)
    assert.equal(replies2.length, 1)
    assert.ok(requestedUrls.some(u => u.includes('nk=60001')))
  } finally {
    process.chdir(prevCwd)
    globalThis.fetch = origFetch
    globalThis[listenerKey] = prevRecorder
    config.messageStatsEnabled = origStatsEnabled
    config.messageStatsExcludeGroups = origExcludeGroups
    store.close()
  }
})

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 20:13:11
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-18 23:20:29
 * @FilePath: /kh-plugin/apps/message-stats.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { screenshot, bodyScale } from '../components/render.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { config } from '../components/runtime.js';
import path from 'node:path';
import { headsDir, pluginRoot, statsDbPath } from '../components/paths.js';
import { isDivingGroup, isGroupAllowed } from '../utils/group-policy.js';
import { log } from '../utils/logger.js';
import { parseQuery } from '../services/message-stats/query.js';
import { buildFocusGraph, buildRelationGraph, parseRelationGraphArgs, withMutualAvatars } from '../services/message-stats/relations.js';
import { buildGroupStats, buildMemberStats, parseStatsArgs } from '../services/message-stats/report.js';
import { buildWordCloud, canWordCloud, buildWordUsage } from '../services/message-stats/wordcloud.js';
import { getGroupName } from '../utils/group-name.js';
import { attachMemberAvatars } from '../utils/member-avatar.js';
import { backfillCoverage } from '../services/message-stats/backfill.js';
import { isFulltextEnabled } from '../services/message-stats/fulltext.js';
import { currentRecorder, readStats } from '../services/message-stats/listener.js';
import { pluginFooter } from '../utils/footer.js';
import { canQueryMember } from '../utils/permission-policy.js';
import { addBotAccounts, removeBotAccounts, manualBots, buildBotViewRows } from '../services/message-stats/bots.js';
import { buildGapReport } from '../services/message-stats/gap-report.js';
import { dictWords, addDictWords, removeDictWords, parseWordCommand } from '../services/message-stats/wordcloud-dict.js';
import { buildRhythmBoard, resolveRhythmPeriod, RHYTHM_MIN_MESSAGES, RHYTHM_MIN_ACTIVE_DAYS } from '../services/message-stats/rhythm.js';



function backupUsage(directory, exclude) {
  try {
    const files = fs.readdirSync(directory, { withFileTypes: true })
      .filter(item => item.isFile() && item.name.startsWith('kh-backup-') && item.name !== exclude);
    const bytes = files.reduce((sum, item) => sum + fs.statSync(path.join(directory, item.name)).size, 0);
    return { count: files.length, bytes };
  } catch { return { count: 0, bytes: 0 }; }
}

let running = 0;
let maintaining = false;
const RELATION_MAX_TARGETS = 3;

async function statsAvatars(ids) {
  const list = (Array.isArray(ids) ? ids : [])
    .filter(id => Number.isSafeInteger(Number(id)) && Number(id) > 0)
    .map(id => ({ id: Number(id), name: String(id) }));
  if (!list.length) return new Map();
  const nodes = await attachMemberAvatars(list).catch(err => {
    log.w('发言统计头像加载失败', err);
    return list;
  });
  return new Map(nodes.map(node => [Number(node.id), { avatar: node.avatar || '', accentColor: node.accentColor || '' }]));
}
// 关系图指令里的 @ 目标（支持一次 @ 多人；忽略 @全体和 Bot 自己）
function relationTargetIds(e) {
  const ids = [];
  for (const segment of Array.isArray(e.message) ? e.message : []) {
    if (segment?.type !== 'at') continue;
    const qq = String(segment.qq ?? '');
    if (!/^\d+$/.test(qq)) continue;
    const id = Number(qq);
    if (id > 0 && id !== Number(e.self_id) && !ids.includes(id)) ids.push(id);
  }
  if (!ids.length && /^\d+$/.test(String(e.at ?? ''))) ids.push(Number(e.at));
  return ids;
}

function relationRangeText(graph) {
  const format = value => new Date(value * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  if (!graph?.dataFrom || !graph?.dataTo) return '数据区间：暂无记录';
  return '数据区间：' + format(graph.dataFrom) + ' → ' + format(graph.dataTo);
}

// 查询他人关系网沿用「查看他人发言统计」权限（判定见 utils/permission-policy.js）

// 人机名单：从 @ 段和正文里的 QQ 号提取目标（最多 50 个）
function parseBotTargets(e) {
  const ids = new Set();
  for (const segment of Array.isArray(e?.message) ? e.message : []) {
    if (segment?.type !== 'at') continue;
    const value = Number(segment.qq ?? segment.data?.qq ?? segment.user_id ?? segment.data?.user_id);
    if (Number.isSafeInteger(value) && value > 0) ids.add(value);
  }
  for (const match of String(e?.msg ?? '').matchAll(/(?<!\d)(\d{5,12})(?!\d)/g)) {
    const value = Number(match[1]);
    if (Number.isSafeInteger(value) && value > 0) ids.add(value);
  }
  return [...ids].slice(0, 50);
}

function formatBotDay(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
}

async function fetchGroupMemberIds(e, gid) {
  if (!gid) return null;
  try {
    const group = e?.group || e?.bot?.pickGroup?.(gid);
    const memberMap = group?.getMemberMap ? await group.getMemberMap() : null;
    if (memberMap instanceof Map) {
      return new Set([...memberMap.keys()].map(Number).filter(id => Number.isSafeInteger(id) && id > 0));
    }
    if (memberMap && typeof memberMap === 'object') {
      return new Set(Object.keys(memberMap).map(Number).filter(id => Number.isSafeInteger(id) && id > 0));
    }
  } catch (err) {
    log.w('人机名单获取群成员列表失败', err);
  }
  return null;
}

// 昵称优先取本群名片，其次 users 表最近昵称
function botDisplayNames(gid, ids) {
  const names = new Map();
  const store = currentRecorder()?.store;
  if (!store) return names;
  try {
    if (gid) for (const [id, name] of store.memberNames(gid) || []) names.set(Number(id), name);
  } catch { /* ignore */ }
  if (ids.length) {
    try {
      const rows = store.read('SELECT user_id, latest_nickname FROM users WHERE user_id IN (' + ids.map(() => '?').join(',') + ')', ids);
      for (const row of rows) {
        if (!names.has(Number(row.user_id)) && row.latest_nickname) names.set(Number(row.user_id), row.latest_nickname);
      }
    } catch { /* ignore */ }
  }
  return names;
}


function chunkWords(words, size = 40) {
  const chunks = [];
  for (let index = 0; index < words.length; index += size) chunks.push(words.slice(index, index + size));
  return chunks;
}

async function sendForwardMessage(e, nodes) {
  const msgs = nodes.map(node => ({ message: node.message, nickname: node.nickname, user_id: node.user_id }));
  try {
    let forward = null;
    if (e.isGroup && e.group?.makeForwardMsg) forward = await e.group.makeForwardMsg(msgs);
    else if (e.friend?.makeForwardMsg) forward = await e.friend.makeForwardMsg(msgs);
    else if (globalThis.Bot?.makeForwardMsg) forward = globalThis.Bot.makeForwardMsg(msgs);
    if (forward) { await e.reply(forward); return; }
  } catch (err) { log.w('词云词表合并转发失败', err); }
  await e.reply(msgs.map(item => item.message).join('\n\n'));
}

export class MessageStats extends plugin {
  constructor() {
    super({
      name: 'kh插件-发言统计', dsc: '查询群成员发言概览', event: 'message', priority: 5000,
      rule: [
        { reg: '^#?(?:发言统计群|群发言统计)(?:\\s|$)', fnc: 'groupStats' },
        { reg: '^#?(?:发言统计|kh发言)(?:\\s|$)', fnc: 'personalStats' },
        { reg: '^#?(?:作息|熬夜|早起|养生)榜', fnc: 'rhythmBoard' },
        { reg: '^#?(?:群关系网|群关系图)', fnc: 'groupRelations' },
        { reg: '^#?(?:关系网|关系图)', fnc: 'personalRelations' },
        { reg: '^#?(?:kh)?(?:添加人机|加入人机|人机添加)(?:\\s|$)', fnc: 'addBots' },
        { reg: '^#?(?:kh)?(?:移除人机|人机移除)(?:\\s|$)', fnc: 'removeBots' },
        { reg: '^#?(?:kh)?(?:查看人机|人机列表)$', fnc: 'viewBots' },
        { reg: '^#?(?:kh)?空洞(?:\\s|$)', fnc: 'gapView' },
        { reg: '^#?(?:kh)?词云排除词', fnc: 'wordStop' },
        { reg: '^#?(?:kh)?词云专有词', fnc: 'wordCustom' },
        { reg: '^#?(?:群词云|词云群|词云)', fnc: 'wordCloudCommand' },
        { reg: '^#kh补录(?:\\s*\\d+天)?$', fnc: 'backfill' },
        { reg: '^#kh强制补录(?:\\s*\\d+天)?$', fnc: 'forceBackfill' },
        { reg: '^#kh(?:备份$|清理过期统计$|清空正文(?:\\s*确认)?$|导出发言(?:\\s|$))', fnc: 'maintain' }]
    });
  }

  async maintain(e) {
    if (!e.isMaster || isDivingGroup(e, config)) return false;
    if (maintaining) { await e.reply('已有统计维护任务在运行'); return true; }
    maintaining = true;
    try {
      const recorder = currentRecorder();
      if (/^#kh清空正文/.test(e.msg)) {
        if (!recorder || recorder.phase !== '就绪' || !recorder.store) throw Error('统计库未就绪');
        if (recorder.purgeTimer) throw Error('已有正文清空任务在运行，请等它完成');
        if (config.messageStatsEnabled && config.messageStatsRetainText === true && isFulltextEnabled())
          throw Error('请先在锅巴关闭“保存消息正文”开关，再清空已存正文');
        if (!/\s*确认$/.test(e.msg)) {
          await e.reply('将清空全库已存正文（只删 message_texts，不动指标），并先生成统计库快照。\n确认请发送：#kh清空正文 确认');
          return true;
        }
        const directory = path.join(pluginRoot, 'temp', 'stats-artifacts');
        const before = recorder.store.textCount();
        const { file } = await readStats(statsDbPath, { kind: 'snapshot', directory }, 0);
        const deleted = recorder.purgeText();
        const message = '已生成正文前快照：' + file +
          '\n清理前正文 ' + before + ' 条；已开始清空，首批删除 ' + deleted + ' 条，剩余批次后台继续。' +
          '\n快照不会自动删除，请自行清理。';
        if (e.message_type === 'private') await e.reply(message);
        else {
          try { await e.bot.pickFriend(e.user_id).sendMsg(message); }
          catch { await e.reply('正文前快照：' + file + '\n已开始清空，快照请自行清理'); }
        }
        return true;
      }
      if (e.msg === '#kh清理过期统计') {
        if (!recorder || recorder.phase !== '就绪') throw Error('统计库未就绪');
        if (!recorder.startCleanup()) throw Error('已有清理任务在运行');
        await e.reply('已开始过期清理，剩余批次将在后台继续；可用 #kh统计 查看状态');
        return true;
      }
      const directory = path.join(pluginRoot,'temp','stats-artifacts');
      let job;
      if (e.msg === '#kh备份') {
        job = {kind:'backup',directory,headsDir,configFile:path.join(pluginRoot,'config','config.yaml')};
      } else {
        const match = /^#kh导出发言\s+(csv|json)(?:\s+(.*))?$/i.exec(e.msg);
        if (!match) throw Error('用法：#kh导出发言 csv 或 json，可追加群、成员和时间范围');
        const request = parseQuery({ msg:'#发言统计 '+(match[2] || ''),group_id:e.group_id,user_id:e.user_id,
          at:e.at,isMaster:true,sender:e.sender },config);
        if (!isGroupAllowed(request.groupId,config)) throw Error('该群不在插件允许范围');
        if (request.userId === null && config.messageStatsOthersDetail === 'off') throw Error('当前设置禁止导出他人的明细');
        job = {...request,kind:'export',format:match[1].toLowerCase(),directory};
      }
      const { file } = await readStats(statsDbPath,job,0);
      let message = '已保存到服务器：'+file;
      if (job.kind === 'backup') {
        const usage = backupUsage(directory, path.basename(file));
        if (usage.count) message += '\n备份目录已有 ' + usage.count + ' 个文件，共 ' + (usage.bytes / 1048576).toFixed(1) + ' MiB；不会自动删除，请自行清理。';
      }
      if (e.message_type === 'private') await e.reply(message);
      else {
        try { await e.bot.pickFriend(e.user_id).sendMsg(message); }
        catch { await e.reply('文件已保存到插件 temp/stats-artifacts，私聊通知失败'); }
      }
    } catch (err) {
      log.w('统计维护失败',err);
      await e.reply('统计维护未完成，请核对参数及日志：' + (err.code ? err.code : String(err.message).split('\n')[0]));
    } finally { maintaining=false; }
    return true;
  }

  async backfill(e) {
    if (!e.isMaster || !e.group_id || isDivingGroup(e, config)) return false;
    const configuredDays = Number(config.messageStatsBackfillDays);
    const defaultDays = configuredDays > 0 ? configuredDays : 30;
    const days = Number(e.msg.match(/(\d+)天$/)?.[1] ?? Math.min(defaultDays, config.messageStatsRetentionDays));
    try {
      const result = await backfillCoverage(currentRecorder(), e.group, e.group_id, e.self_id, days, undefined, {
        alive: () => { const ws = e.bot?.ws; return !ws || ws.readyState === 1; },
        onPlan: async gaps => {
          const format = value => new Date(value * 1000).toLocaleString('zh-CN',
            { timeZone: 'Asia/Shanghai', hour12: false });
          const shown = gaps.slice(0, 15);
          await e.reply('补录目标区间（' + gaps.length + ' 段）：\n' +
            shown.map((gap, index) => (index + 1) + '. ' + format(gap.from) + ' → ' + format(gap.to)).join('\n') +
            (gaps.length > shown.length ? '\n……还有 ' + (gaps.length - shown.length) + ' 段未列出' : ''));
        }
      });
      await e.reply(result);
    } catch (err) {
      log.w('群发言补录未完成', err);
      await e.reply('补录未完成：' + err.message);
    }
    return true;
  }

  async forceBackfill(e) {
    if (!e.isMaster || !e.group_id || isDivingGroup(e, config)) return false;
    const configuredDays = Number(config.messageStatsBackfillDays);
    const defaultDays = configuredDays > 0 ? configuredDays : 30;
    const days = Number(e.msg.match(/(\d+)天$/)?.[1] ?? Math.min(defaultDays, config.messageStatsRetentionDays));
    const gid = Number(e.group_id);
    const recorder = currentRecorder();
    let count = 0, oldFloor = 0, emptyCount = 0;
    try {
      const store = recorder?.store;
      if (store) {
        const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10).replaceAll('-', '');
        const countKey = 'force_backfill:' + day + ':' + gid;
        count = (Number(store.maintenance(countKey)) || 0) + 1;
        store.setMaintenance(countKey, count);
        oldFloor = Number(store.historyFloor(gid) || 0);
        const covRows = (typeof store.coverageDetailed === 'function' ? store.coverageDetailed(gid, 'metrics') : store.coverage(gid, 'metrics')) || [];
        emptyCount = covRows.filter(row => String(row?.source || '') === 'empty').length;
      }
    } catch { /* ignore */ }
    const warning = count >= 3 ? '今日该群已强制补录 ' + count + ' 次，请注意频率；' : '';
    const head = '【强制补录】今日第 ' + count + ' 次；' + warning +
      (oldFloor ? '忽略历史下界 ' + new Date(oldFloor * 1000).toLocaleString('zh-CN') + '；' : '') +
      (emptyCount ? '忽略 ' + emptyCount + ' 段 empty 覆盖；' : '');
    try {
      const result = await backfillCoverage(recorder, e.group, e.group_id, e.self_id, days, undefined, {
        alive: () => { const ws = e.bot?.ws; return !ws || ws.readyState === 1; },
        ignoreFloor: true,
        ignoreEmptyCoverage: true,
        pageSize: 1000,
        adaptivePageSize: true,
        sessionMinutes: 40,
        maxPages: 100,
        onPlan: async gaps => {
          const format = value => new Date(value * 1000).toLocaleString('zh-CN',
            { timeZone: 'Asia/Shanghai', hour12: false });
          const shown = gaps.slice(0, 15);
          await e.reply(head + '补录目标区间（' + gaps.length + ' 段）：\n' +
            shown.map((gap, index) => (index + 1) + '. ' + format(gap.from) + ' → ' + format(gap.to)).join('\n') +
            (gaps.length > shown.length ? '\n……还有 ' + (gaps.length - shown.length) + ' 段未列出' : ''));
        }
      });
      await e.reply(head + result);
    } catch (err) {
      log.w('群发言强制补录未完成', err);
      await e.reply('强制补录未完成：' + err.message);
    }
    return true;
  }

  async groupRelations(e) {
    if (isDivingGroup(e, config) || config.userBlacklist.includes(Number(e.user_id))) return false;
    const recorder = currentRecorder();
    if (!recorder || recorder.phase !== '就绪' || !recorder.store) {
      await e.reply('发言统计库未就绪，请稍后再试');
      return true;
    }
    let request;
    try { request = parseRelationGraphArgs(e.msg); }
    catch (err) { await e.reply(err.message); return true; }
    const gid = Number(e.group_id);
    if (!Number.isSafeInteger(gid) || gid <= 0) { await e.reply('请在群内使用关系图'); return true; }
    if (!isGroupAllowed(gid, config)) { await e.reply('该群不在插件允许范围'); return true; }
    const configured = Math.min(50, Math.max(3, Number(config.messageStatsRelationMembers) || 15));
    const members = Math.min(50, Math.max(3, request.members ?? configured));
    try {
      const graph = buildRelationGraph(recorder.store, gid, request.start, request.end, { limit: members });
      if (graph.nodes.length < 3 || !graph.lines.length) {
        await e.reply('这段时间群里的 @/回复互动太少，暂不生成关系网（' + relationRangeText(graph) + '）');
        return true;
      }
      await this.replyRelationGraph(e, graph, { title: '群关系网 · ' + getGroupName(gid), focus: false });
    } catch (err) {
      log.w('群关系网生成失败', err);
      await e.reply('群关系网生成失败，请稍后再试');
    }
    return true;
  }

  async personalRelations(e) {
    if (isDivingGroup(e, config) || config.userBlacklist.includes(Number(e.user_id))) return false;
    const recorder = currentRecorder();
    if (!recorder || recorder.phase !== '就绪' || !recorder.store) {
      await e.reply('发言统计库未就绪，请稍后再试');
      return true;
    }
    let request;
    try { request = parseRelationGraphArgs(e.msg); }
    catch (err) { await e.reply(err.message); return true; }
    const gid = Number(e.group_id);
    if (!Number.isSafeInteger(gid) || gid <= 0) { await e.reply('请在群内使用关系图'); return true; }
    if (!isGroupAllowed(gid, config)) { await e.reply('该群不在插件允许范围'); return true; }
    let targets = relationTargetIds(e);
    if (!targets.length) targets = [Number(e.user_id)];
    if (targets.length > RELATION_MAX_TARGETS) {
      targets = targets.slice(0, RELATION_MAX_TARGETS);
      await e.reply('一次最多查询 ' + RELATION_MAX_TARGETS + ' 名成员，已按前 ' + RELATION_MAX_TARGETS + ' 名生成');
    }
    const allowed = targets.filter(id => canQueryMember(e, id, config.messageStatsOthersDetail));
    if (!allowed.length) {
      await e.reply('没有权限查看他人的关系网（可在锅巴调整「查看他人发言统计」权限）');
      return true;
    }
    const configured = Math.min(50, Math.max(3, Number(config.messageStatsRelationMembers) || 15));
    const members = Math.min(50, Math.max(3, request.members ?? configured));
    const related = Math.max(0, members - allowed.length);
    try {
      const graph = buildFocusGraph(recorder.store, gid, request.start, request.end, { focuses: allowed, limit: related });
      const names = graph.focusNames || [];
      const label = names.length === 1 ? names[0] : names.join('、');
      if (graph.nodes.length < 3 || !graph.lines.length) {
        await e.reply('这些成员之间的 @/回复互动太少，暂不生成关系网（' + relationRangeText(graph) + '）');
        return true;
      }
      await this.replyRelationGraph(e, graph, { title: '关系网 · ' + label, focus: true });
      if (allowed.length < targets.length) await e.reply('部分成员没有权限查看，已跳过');
    } catch (err) {
      log.w('个人关系网生成失败', err);
      await e.reply('关系网生成失败，请稍后再试');
    }
    return true;
  }
  async replyRelationGraph(e, graph, { title, focus }) {
    const nodes = await attachMemberAvatars(graph.nodes).catch(err => {
      log.w('关系网头像加载失败，改用首字头像', err);
      return graph.nodes;
    });
    const avatarInfo = new Map(nodes.map(node => [Number(node.id),
      { avatar: node.avatar || '', accentColor: node.accentColor || '' }]));
    const extraIds = new Set();
    for (const item of graph.mutual) { extraIds.add(Number(item.a)); extraIds.add(Number(item.b)); }
    for (const node of graph.nodes) extraIds.delete(Number(node.id));
    if (extraIds.size) {
      const extras = await attachMemberAvatars([...extraIds].map(id => ({ id, name: String(id) })))
        .catch(() => []);
      for (const node of extras) avatarInfo.set(Number(node.id),
        { avatar: node.avatar || '', accentColor: node.accentColor || '' });
    }
    const mutual = withMutualAvatars(graph.mutual, avatarInfo);
    let image = null;
    let timer;
    try {
      image = await Promise.race([
        screenshot('stats-relation', randomUUID(), {
          target: title,
          stats: relationRangeText(graph),
          total: focus ? (graph.myTotal ?? graph.total) : graph.total,
          kinds: focus ? (graph.myKinds ?? graph.kinds) : graph.kinds,
          people: graph.people,
          imgType: 'png',
          footer: pluginFooter(),
          nodes,
          lines: graph.lines,
          mutual
        }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('关系网渲染超时')), 15000); })
      ]);
    } catch (err) { log.w('关系网渲染失败', err); }
    finally { clearTimeout(timer); }
    await e.reply(image || (title + ' 渲染失败，请稍后再试'));
  }
  async groupStats(e) {
    if (isDivingGroup(e, config) || config.userBlacklist.includes(Number(e.user_id))) return false;
    const recorder = currentRecorder();
    if (!recorder || recorder.phase !== '就绪' || !recorder.store) {
      await e.reply('发言统计库未就绪，请稍后再试');
      return true;
    }
    let request;
    try { request = parseStatsArgs(e.msg); }
    catch (err) { await e.reply(err.message); return true; }
    const gid = Number(e.group_id);
    if (!Number.isSafeInteger(gid) || gid <= 0) { await e.reply('请在群内使用发言统计'); return true; }
    if (!isGroupAllowed(gid, config)) { await e.reply('该群不在插件允许范围'); return true; }
    try {
      const report = buildGroupStats(recorder.store, gid, { days: request.days, groupName: getGroupName(gid) });
      const cloud = await buildWordCloud(recorder.store, gid, {
        start: report.period.start, end: report.period.end, config
      });
      report.fields.wordCloud = cloud;
      report.chartData.wordCloud = cloud;
      const avatars = await statsAvatars(report.avatarIds);
      for (const item of report.fields.ranking) item.avatar = avatars.get(Number(item.id))?.avatar || '';
      for (const pair of report.fields.bestPairs) {
        pair.leftAvatar = avatars.get(Number(pair.leftId))?.avatar || '';
        pair.rightAvatar = avatars.get(Number(pair.rightId))?.avatar || '';
      }
      try {
        const board = buildRhythmBoard(recorder.store, gid, report.period.start, report.period.end);
        if (board.eligibleCount > 0) {
          report.fields.rhythm = {
            eligibleCount: board.eligibleCount,
            night: board.boards.night.slice(0, 5),
            early: board.boards.early.slice(0, 5),
            health: board.boards.health.slice(0, 5)
          };
        }
      } catch (err) { log.w('作息榜计算失败', err); }
      await this.sendStatsReport(e, 'stats-group', report);
    } catch (err) {
      log.w('群发言统计生成失败', err);
      await e.reply('群发言统计生成失败，请稍后再试');
    }
    return true;
  }

  async personalStats(e) {
    if (isDivingGroup(e, config) || config.userBlacklist.includes(Number(e.user_id))) return false;
    const recorder = currentRecorder();
    if (!recorder || recorder.phase !== '就绪' || !recorder.store) {
      await e.reply('发言统计库未就绪，请稍后再试');
      return true;
    }
    let request;
    try { request = parseStatsArgs(e.msg); }
    catch (err) { await e.reply(err.message); return true; }
    const gid = Number(e.group_id);
    if (!Number.isSafeInteger(gid) || gid <= 0) { await e.reply('请在群内使用发言统计'); return true; }
    if (!isGroupAllowed(gid, config)) { await e.reply('该群不在插件允许范围'); return true; }
    const targetId = relationTargetIds(e)[0] || Number(e.user_id);
    if (!canQueryMember(e, targetId, config.messageStatsOthersDetail)) {
      await e.reply('没有权限查看他人的发言统计（可在锅巴调整「查看他人发言统计」权限）');
      return true;
    }
    try {
      const report = buildMemberStats(recorder.store, gid, {
        days: request.days, userId: targetId, groupName: getGroupName(gid)
      });
      const cloud = await buildWordCloud(recorder.store, gid, {
        start: report.period.start, end: report.period.end, userId: targetId, config
      });
      report.fields.wordCloud = cloud;
      report.chartData.wordCloud = cloud;
      const avatars = await statsAvatars(report.avatarIds);
      report.fields.avatar = avatars.get(Number(targetId))?.avatar || '';
      for (const item of report.fields.myInteractions) item.avatar = avatars.get(Number(item.id))?.avatar || '';
      for (const item of report.fields.interactionsToMe) item.avatar = avatars.get(Number(item.id))?.avatar || '';
      try {
        const board = buildRhythmBoard(recorder.store, gid, report.period.start, report.period.end);
        if (board.eligibleCount > 0) {
          const profile = {};
          let eligible = true;
          for (const kind of ['night', 'early', 'health']) {
            const item = board.boards[kind].find(entry => entry.id === targetId);
            if (!item) { eligible = false; break; }
            profile[kind] = { rank: item.rank, total: board.eligibleCount, score: item.score, scoreText: item.scoreText, detail: item.detail };
          }
          if (eligible) report.fields.rhythm = profile;
        }
      } catch (err) { log.w('个人作息排名计算失败', err); }
      await this.sendStatsReport(e, 'stats-member', report);
    } catch (err) {
      log.w('个人发言统计生成失败', err);
      await e.reply('发言统计生成失败，请稍后再试');
    }
    return true;
  }

  async rhythmBoard(e) {
    if (isDivingGroup(e, config) || config.userBlacklist.includes(Number(e.user_id))) return false;
    const recorder = currentRecorder();
    if (!recorder || recorder.phase !== '就绪' || !recorder.store) {
      await e.reply('发言统计库未就绪，请稍后再试');
      return true;
    }
    const gid = Number(e.group_id);
    if (!Number.isSafeInteger(gid) || gid <= 0) { await e.reply('请在群内使用作息榜'); return true; }
    if (!isGroupAllowed(gid, config)) { await e.reply('该群不在插件允许范围'); return true; }
    const raw = String(e.msg ?? '').trim().replace(/^#/, '');
    const match = raw.match(/^(作息|熬夜|早起|养生)榜(.*)$/);
    const rest = (match?.[2] || '').trim();
    const tokens = rest ? rest.split(/\s+/) : [];
    const kindMap = { 熬夜: 'night', 早起: 'early', 养生: 'health' };
    let kind = match?.[1] && match[1] !== '作息' ? match[1] : null, days = null;
    for (const token of tokens) {
      if (kindMap[token]) kind = token;
      else if (/^\d+天$/.test(token)) days = Number(token.slice(0, -1));
      else { await e.reply('用法：#作息榜 [熬夜|早起|养生] [N天]（也支持 #熬夜榜 / #早起榜 / #养生榜 [N天]）'); return true; }
    }
    if (days !== null && (!Number.isSafeInteger(days) || days < 1 || days > config.messageStatsRetentionDays)) {
      await e.reply('天数须在 1 到 ' + config.messageStatsRetentionDays + ' 之间');
      return true;
    }
    try {
      const period = resolveRhythmPeriod(recorder.store, gid, days);
      if (period.empty) { await e.reply('该群暂无发言数据'); return true; }
      const board = buildRhythmBoard(recorder.store, gid, period.start, period.end);
      if (!board.eligibleCount) {
        await e.reply('样本不足，暂无法生成作息榜（成员需发言 ≥' + RHYTHM_MIN_MESSAGES + ' 条且活跃 ≥' + RHYTHM_MIN_ACTIVE_DAYS + ' 天）');
        return true;
      }
      const keys = kind ? [kindMap[kind]] : ['night', 'early', 'health'];
      const titles = { night: '熬夜榜', early: '早起榜', health: '养生榜' };
      const hints = { night: '0–6点占比', early: '6–9点第一条', health: '综合评分' };
      const columns = keys.map(key => ({ key, title: titles[key], hint: hints[key], items: board.boards[key].slice(0, 10).map(item => ({ ...item })) }));
      const rhythmIds = [...new Set(columns.flatMap(col => col.items.map(item => item.id)))];
      const rhythmAvatars = await statsAvatars(rhythmIds);
      for (const col of columns) {
        for (const item of col.items) item.avatar = rhythmAvatars.get(Number(item.id))?.avatar || '';
      }
      const rangeText = days ? '最近 ' + days + ' 天' : '全部数据';
      const subtitle = getGroupName(gid) + ' · ' + rangeText + ' · 仅统计样本充足成员（≥' + RHYTHM_MIN_MESSAGES + '条 / ≥' + RHYTHM_MIN_ACTIVE_DAYS + '天）';
      let image = null, timer;
      try {
        image = await Promise.race([
          screenshot('rhythm', randomUUID(), {
            title: '作息榜', subtitle, columns, single: keys.length === 1,
            footer: pluginFooter(), bodyScale: bodyScale(config.renderScale), imgType: 'png'
          }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('作息榜渲染超时')), 15000); })
        ]);
      } catch (err) { log.w('作息榜渲染失败', err); }
      finally { clearTimeout(timer); }
      await e.reply(image || '作息榜渲染失败，请稍后再试');
    } catch (err) {
      log.w('作息榜生成失败', err);
      await e.reply('作息榜生成失败，请稍后再试');
    }
    return true;
  }

  async wordCloudCommand(e) {
    if (isDivingGroup(e, config) || config.userBlacklist.includes(Number(e.user_id))) return false;
    const recorder = currentRecorder();
    if (!recorder || recorder.phase !== '就绪' || !recorder.store) {
      await e.reply('发言统计库未就绪，请稍后再试');
      return true;
    }
    const gid = Number(e.group_id);
    if (!Number.isSafeInteger(gid) || gid <= 0) { await e.reply('请在群内使用词云'); return true; }
    if (!isGroupAllowed(gid, config)) { await e.reply('该群不在插件允许范围'); return true; }
    if (!canWordCloud(config, gid)) {
      await e.reply('词云功能未开启：请先在配置中开启「保存消息正文」并确认授权文件');
      return true;
    }
    let rankLimit = Math.min(100, Math.max(1, Number(config.wordcloudRankLimit) || 20));
    const raw = String(e.msg ?? '').trim().replace(/^#/, '');
    const groupMode = /^(?:群词云|词云群)/.test(raw);
    let text = groupMode ? raw.replace(/^(?:群词云|词云群)/, '') : raw.replace(/^词云/, '');
    text = text.replace(/\[CQ:[^\]]*\]/g, ' ').replace(/@\S+/g, ' ').replace(/\s+/g, ' ').trim();
    const tokens = text ? text.split(/\s+/) : [];
    const maxDays = Math.max(1, Number(config.messageStatsRetentionDays) || 730);
    let days = null;
    const args = [];
    for (const token of tokens) {
      if (token === '全部') { days = null; continue; }
      const dayMatch = token.match(/^(\d+)天$/);
      if (dayMatch) {
        const value = Number(dayMatch[1]);
        if (!Number.isSafeInteger(value) || value < 1 || value > maxDays) {
          await e.reply('天数须在 1 到 ' + maxDays + ' 之间');
          return true;
        }
        days = value;
        continue;
      }
      args.push(token);
    }
    if (args.length && /^\d+$/.test(args[0])) {
      const override = Number(args[0]);
      if (override < 1 || override > 100) { await e.reply('排行人数须在 1 到 100 之间'); return true; }
      rankLimit = override;
      args.shift();
    }
    const keyword = args.join(' ').trim();
    const end = Math.floor(Date.now() / 1000) + 1;
    const start = days ? end - days * 86400 : 0;
    const targets = relationTargetIds(e);

    if (keyword) {
      if (keyword.length > 32) { await e.reply('关键词太长了，请控制在 32 字以内'); return true; }
      try {
        const usage = await buildWordUsage(recorder.store, gid, {
          start, end, word: keyword, config, limit: rankLimit
        });
        if (!usage.enabled) { await e.reply('词云功能未开启：请先在配置中开启「保存消息正文」并确认授权文件'); return true; }
        if (!usage.userCount) { await e.reply('没有找到使用「' + keyword + '」的正文'); return true; }
        const maxCount = usage.users[0]?.count || 1;
        const avatars = await statsAvatars(usage.users.map(user => user.id));
        const keywordRank = usage.users.map((user, index) => ({
          rank: index + 1, id: user.id, name: user.name, count: user.count,
          initial: String(user.name || '?').slice(0, 1),
          avatar: avatars.get(Number(user.id))?.avatar || '',
          barWidth: Math.max(6, Math.round(user.count / maxCount * 100))
        }));
        await this.sendWordCloudCard(e, {
          mode: 'keyword',
          title: '关键词使用排行',
          subtitle: getGroupName(gid) + ' · ' + relationRangeText({ dataFrom: usage.dataFrom, dataTo: usage.dataTo }),
          keyword,
          totalCount: usage.totalCount,
          totalMessages: usage.totalMessages,
          userCount: usage.userCount,
          keywordRank,
          rankLimit,
          note: usage.note
        });
      } catch (err) {
        log.w('词云关键词查询失败', err);
        await e.reply('词云查询失败，请稍后再试');
      }
      return true;
    }

    let targetId = null;
    if (!groupMode) {
      if (targets.length) {
        targetId = Number(targets[0]);
        if (!canQueryMember(e, targetId, config.messageStatsOthersDetail)) {
          await e.reply('没有权限查看他人的词云（可在锅巴调整「查看他人发言统计」权限）');
          return true;
        }
      } else {
        targetId = Number(e.user_id);
      }
    }
    try {
      const cloud = await buildWordCloud(recorder.store, gid, {
        start, end, userId: targetId, config
      });
      if (!cloud.enabled) { await e.reply('词云功能未开启：请先在配置中开启「保存消息正文」并确认授权文件'); return true; }
      if (!cloud.words.length) { await e.reply('没有可用的词云数据（可能正文留存不足或发言太少）'); return true; }
      const maxCount = cloud.words[0]?.count || 1;
      const wordRank = cloud.words.slice(0, rankLimit).map((word, index) => ({
        rank: index + 1, text: word.text, initial: String(word.text).slice(0, 1).toUpperCase(),
        count: word.count, barWidth: Math.max(6, Math.round(word.count / maxCount * 100))
      }));
      let title = '群聊词云';
      if (!groupMode) {
        if (targetId === Number(e.user_id)) title = '我的词云';
        else {
          const names = recorder.store.memberNames(gid) || new Map();
          const targetName = names.get(targetId) || names.get(String(targetId)) || String(targetId);
          title = targetName + ' 的词云';
        }
      }
      await this.sendWordCloudCard(e, {
        mode: 'wordcloud',
        title,
        subtitle: getGroupName(gid) + ' · ' + relationRangeText({ dataFrom: cloud.dataFrom, dataTo: cloud.dataTo }),
        wordRank,
        cloudJson: JSON.stringify(cloud.words.slice(0, 200).map(word => ({ word: word.text, weight: word.count }))),
        rankLimit,
        note: cloud.note
      });
    } catch (err) {
      log.w('词云生成失败', err);
      await e.reply('词云生成失败，请稍后再试');
    }
    return true;
  }

  async addBots(e) {
    if (isDivingGroup(e, config)) return false;
    if (!e.isMaster) { await e.reply('只有 Bot 主人可以维护人机名单'); return true; }
    const ids = parseBotTargets(e);
    if (!ids.length) { await e.reply('用法：#添加人机 @某人 或直接发 QQ 号，可一次多个'); return true; }
    const gid = Number(e.group_id) || 0;
    const names = botDisplayNames(gid, ids);
    const { added, existed } = addBotAccounts(ids.map(id => ({ id, name: names.get(id) || '' })), { by: Number(e.user_id) });
    const label = id => (names.get(id) || id) + '(' + id + ')';
    const lines = [];
    if (added.length) lines.push('已加入人机名单：' + added.map(label).join('、'));
    if (existed.length) lines.push('已在名单中：' + existed.map(label).join('、'));
    if (!lines.length) lines.push('没有可加入的号码');
    lines.push('名单只影响排名/统计/关系网/词云，头像昵称照常记录');
    await e.reply(lines.join('\n'));
    return true;
  }

  async removeBots(e) {
    if (isDivingGroup(e, config)) return false;
    if (!e.isMaster) { await e.reply('只有 Bot 主人可以维护人机名单'); return true; }
    const ids = parseBotTargets(e);
    if (!ids.length) { await e.reply('用法：#移除人机 @某人 或直接发 QQ 号，可一次多个'); return true; }
    const known = new Map(manualBots().map(bot => [bot.id, bot.name]));
    const { removed, missing } = removeBotAccounts(ids);
    const label = id => (known.get(id) || id) + '(' + id + ')';
    const lines = [];
    if (removed.length) lines.push('已移出人机名单：' + removed.map(label).join('、'));
    if (missing.length) lines.push('不在名单中：' + missing.join('、'));
    if (!lines.length) lines.push('没有可移除的号码');
    await e.reply(lines.join('\n'));
    return true;
  }

  async viewBots(e) {
    if (isDivingGroup(e, config) || config.userBlacklist.includes(Number(e.user_id))) return false;
    const list = manualBots();
    const gid = Number(e.group_id) || 0;
    const names = botDisplayNames(gid, list.map(bot => bot.id));
    const groupMemberIds = await fetchGroupMemberIds(e, gid);
    const rows = buildBotViewRows(list, { gid, names, groupMemberIds, formatDay: formatBotDay });
    let avatars = new Map();
    if (rows.length) {
      try {
        const nodes = await attachMemberAvatars(rows.map(item => ({ id: item.id, name: item.name })));
        avatars = new Map(nodes.map(node => [Number(node.id), node.avatar || '']));
      } catch (err) { log.w('人机名单头像加载失败', err); }
    }
    const templateBots = rows.map(({ id, ...rest }) => ({
      ...rest,
      avatar: avatars.get(id) || ''
    }));
    const hasMasked = templateBots.some(bot => bot.masked);
    let image = null;
    try {
      image = await screenshot('bots', randomUUID(), {
        bots: templateBots, total: templateBots.length, hasMasked, groupName: gid ? getGroupName(gid) : '',
        footer: pluginFooter(), bodyScale: bodyScale(config.renderScale), imgType: 'png'
      });
    } catch (err) { log.w('人机名单渲染失败', err); }
    await e.reply(image || '人机名单渲染失败，请稍后再试');
    return true;
  }

  async wordStop(e) { return this.editWordDict(e, 'stop'); }
  async wordCustom(e) { return this.editWordDict(e, 'custom'); }

  async editWordDict(e, kind) {
    if (isDivingGroup(e, config)) return false;
    const label = kind === 'custom' ? '专有词' : '排除词';
    const { action, words } = parseWordCommand(e.msg);
    if (action === 'view') {
      const list = dictWords(kind);
      const head = '词云' + label + '（用户 ' + list.length + ' 个）';
      if (!list.length) {
        await e.reply(head + '\n还没有自定义的' + label + '，用「#词云' + label + ' 添加 词」来添加');
        return true;
      }
      if (list.length > 40) {
        const nickname = 'kh-plugin', uin = String(e.self_id || 80000000);
        const nodes = [
          { nickname, user_id: uin, message: head + '\n内置词表另计，不在此列表' },
          ...chunkWords(list).map(chunk => ({ nickname, user_id: uin, message: chunk.join('、') }))
        ];
        await sendForwardMessage(e, nodes);
        return true;
      }
      await e.reply(head + '\n' + list.join('、'));
      return true;
    }
    if (!e.isMaster) { await e.reply('只有 Bot 主人可以修改词云' + label); return true; }
    if (!words.length) {
      await e.reply('用法：#词云' + label + (action === 'add' ? ' 添加 词1 词2' : ' 删除 词1'));
      return true;
    }
    if (action === 'add') {
      const { added, existed, rejected } = addDictWords(kind, words);
      const lines = [];
      if (added.length) lines.push('已加入' + label + '：' + added.join('、'));
      if (existed.length) lines.push('已存在：' + existed.join('、'));
      if (rejected.length) lines.push('未加入：' + rejected.map(item => item.word + '（' + item.reason + '）').join('、'));
      lines.push('当前共 ' + dictWords(kind).length + ' 个，词云缓存已失效');
      await e.reply(lines.join('\n'));
      return true;
    }
    const { removed, missing } = removeDictWords(kind, words);
    const lines = [];
    if (removed.length) lines.push('已移除' + label + '：' + removed.join('、'));
    if (missing.length) lines.push('不在列表：' + missing.join('、'));
    if (!lines.length) lines.push('没有需要移除的词');
    lines.push('当前共 ' + dictWords(kind).length + ' 个');
    await e.reply(lines.join('\n'));
    return true;
  }

  async gapView(e) {
    if (isDivingGroup(e, config) || config.userBlacklist.includes(Number(e.user_id))) return false;
    const recorder = currentRecorder();
    if (!recorder || recorder.phase !== '就绪' || !recorder.store) {
      await e.reply('发言统计库未就绪，请稍后再试');
      return true;
    }
    const gid = Number(e.group_id);
    if (!Number.isSafeInteger(gid) || gid <= 0) { await e.reply('请在群内使用空洞检查'); return true; }
    const matched = String(e.msg ?? '').match(/(\d+)\s*天/);
    const days = Math.min(60, Math.max(1, matched ? Number(matched[1]) : 3));
    const modeText = config.messageStatsBackfill === 'recent'
      ? '自动补录：最近 3 天内的空洞，每 10 分钟检查一次'
      : config.messageStatsBackfill === 'on' ? '自动补录：全量模式（30 分钟一轮）'
        : '自动补录已关闭，空洞需要手动 #kh补录N天';
    let image = null;
    try {
      const report = buildGapReport(recorder.store, gid, { days });
      image = await screenshot('gaps', randomUUID(), {
        ...report.fields,
        groupName: getGroupName(gid),
        autoNote: modeText,
        footer: pluginFooter(), bodyScale: bodyScale(config.renderScale), imgType: 'png'
      });
    } catch (err) { log.w('空洞检查渲染失败', err); }
    await e.reply(image || '空洞检查渲染失败，请稍后再试');
    return true;
  }

  async sendWordCloudCard(e, payload) {
    let image = null, timer;
    try {
      image = await Promise.race([
        screenshot('wordcloud', randomUUID(), {
          ...payload,
          bodyScale: bodyScale(config.renderScale),
          footer: pluginFooter(),
          imgType: 'png'
        }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('词云渲染超时')), 20000); })
      ]);
    } catch (err) { log.w('词云卡片渲染失败', err); }
    finally { clearTimeout(timer); }
    await e.reply(image || '词云渲染失败，请稍后再试');
  }

  async sendStatsReport(e, templateName, report) {
    let image = null, timer;
    try {
      image = await Promise.race([
        screenshot(templateName, randomUUID(), {
          ...report.fields,
          chartDataJson: JSON.stringify(report.chartData),
          footer: pluginFooter(),
          imgType: 'png'
        }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('统计卡渲染超时')), 20000); })
      ]);
    } catch (err) {
      log.w('发言统计卡渲染失败', err);
    } finally { clearTimeout(timer); }
    await e.reply(image || '发言统计渲染失败，请稍后再试');
  }
}
/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 20:13:11
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 20:44:46
 * @FilePath: /kh-plugin/apps/message-stats.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { bodyScale, screenshot } from '../components/render.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { config } from '../components/runtime.js';
import path from 'node:path';
import { headsDir, pluginRoot, statsDbPath } from '../components/paths.js';
import { isDivingGroup, isGroupAllowed } from '../utils/group-policy.js';
import { log } from '../utils/logger.js';
import { parseQuery } from '../services/message-stats/query.js';
import { buildFocusGraph, buildRelationGraph, parseRelationGraphArgs, withMutualAvatars } from '../services/message-stats/relations.js';
import { getGroupName } from '../utils/group-name.js';
import { attachMemberAvatars } from '../utils/member-avatar.js';
import { backfillCoverage } from '../services/message-stats/backfill.js';
import { isFulltextEnabled } from '../services/message-stats/fulltext.js';
import { currentRecorder, readStats } from '../services/message-stats/listener.js';

function heatCalendar(request, bands) {
  const months = new Map();
  let max = 1;
  for (const counts of Object.values(bands)) max = Math.max(max, ...counts);
  for (let t = request.start; t < request.end; t += 86400) {
    const date = new Date((t+28800)*1000).toISOString().slice(0,10);
    const month = date.slice(0,7);
    if (!months.has(month)) months.set(month, { month, days:[] });
    const counts = bands[date.replaceAll('-','')] || [0,0,0,0];
    months.get(month).days.push({ day: Number(date.slice(8)), shades: counts.map(n => n ? 0.18 + 0.82*Math.log1p(n)/Math.log1p(max) : 0) });
  }
  return [...months.values()];
}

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

// 查询他人关系网沿用「查看他人发言统计」权限
function canQueryMember(e, targetId) {
  if (Number(targetId) === Number(e.user_id)) return true;
  const policy = config.messageStatsOthersDetail;
  if (policy === 'master') return e.isMaster === true;
  if (policy === 'admin') {
    return e.isMaster === true || e.member?.is_owner === true || e.member?.is_admin === true ||
      ['owner', 'admin'].includes(e.sender?.role);
  }
  return false;
}

export class MessageStats extends plugin {
  constructor() {
    super({
      name: 'kh插件-发言统计', dsc: '查询群成员发言概览', event: 'message', priority: 5000,
      rule: [{ reg: '^#?(?:发言统计|kh发言|发言热力图|群发言榜|发言趋势)', fnc: 'overview' },
        { reg: '^#?(?:群关系网|群关系图)', fnc: 'groupRelations' },
        { reg: '^#?(?:关系网|关系图)', fnc: 'personalRelations' },
        { reg: '^#kh补录(?:\\s*\\d+天)?$', fnc: 'backfill' },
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
          await e.reply('补录目标区间（' + gaps.length + ' 段）：\n' +
            gaps.map((gap, index) => (index + 1) + '. ' + format(gap.from) + ' → ' + format(gap.to)).join('\n'));
        }
      });
      await e.reply(result);
    } catch (err) {
      log.w('群发言补录未完成', err);
      await e.reply('补录未完成：' + err.message);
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
  async overview(e) {
    if (isDivingGroup(e, config) || config.userBlacklist.includes(Number(e.user_id))) return false;
    let request;
    const trend = /^#?发言趋势/.test(e.msg);
    const heatmap = /^#?发言热力图/.test(e.msg);
    const ranking = /^#?群发言榜/.test(e.msg);
    const directToGroup = heatmap || /^#?发言统计/.test(e.msg);
    try {
      let msg = e.msg;
      if (trend) msg=msg.replace(/^#?发言趋势/,'#发言统计 ');
      if (heatmap) msg = msg.replace(/^#?发言热力图/, '#发言统计 一年 ');
      if (ranking) msg = msg.replace(/^#?群发言榜/, '#发言统计 群 ');
      request = parseQuery({ msg, group_id:e.group_id, user_id:e.user_id, at:e.at, sender:e.sender,
        member:e.member, isMaster:e.isMaster }, config);
      if (trend && request.type) throw Error('长期趋势按全部消息统计，不支持类型筛选');
      request.allMonths = trend && !/(?:\d+天|本月|上月|一年)/.test(msg);
      request.view = trend ? 'trend' : ranking ? 'ranking' : heatmap ? 'heatmap' : 'overview';
    }
    catch (err) { await e.reply(err.message); return true; }
    if (!isGroupAllowed(request.groupId, config)) { await e.reply('该群不在插件允许范围'); return true; }
    const send = async payload => {
      if (directToGroup) {
        if (e.message_type === 'group' && Number(e.group_id) === Number(request.groupId)) {
          return e.reply(payload);
        }
        try {
          await e.bot.pickGroup(request.groupId).sendMsg(payload);
          return;
        } catch (err) {
          await e.reply('发送到目标群失败，请确认 Bot 仍在群内');
          return;
        }
      }
      if (request.privateReply && e.message_type !== 'private') {
        await e.bot.pickFriend(e.user_id).sendMsg(payload);
      } else await e.reply(payload);
    };
    if (running >= 2) { await e.reply('发言统计正在查询，请稍后再试'); return true; }
    running++;
    try {
      const data = await readStats(statsDbPath, request);
      if (ranking || trend) {
        const lines = trend ? data.trend.map(row=>row.month+'　'+row.n+' 条 · '+row.chars+' 字') : data.ranking.map((row,i) => (i+1) + '. ' + row.name + '　' + row.n + ' 条');
        const heading = trend ? '发言趋势 · ' + (request.allMonths ? '最近有记录的 24 个月' : request.range) : '群发言榜 · ' + request.range;
        const empty = trend && !data.available
          ? '长期趋势未开启：请主人在锅巴开启「长期发言趋势」（messageStatsRollup: true）后重试'
          : '暂无记录';
        const reply = heading + '\n' + (lines.join('\n') || empty);
        if (directToGroup) await send(reply);
        else if (request.privateReply && e.message_type !== 'private') {
          try { await e.bot.pickFriend(e.user_id).sendMsg(reply); } catch { await e.reply('私发统计失败'); }
        } else await e.reply(reply);
        return true;
      }
      const target = data.name || '全群';
      const peak = data.hours.indexOf(Math.max(...data.hours));
      const lines = [target + ' · 发言统计（' + request.range + '）',
      '消息 ' + data.total + ' 条，文字 ' + data.chars + ' 字，图片 ' + data.images + ' 张，表情 ' + data.faces + ' 个'];
      if (request.type) lines.push('按消息主类型筛选：' + request.type);
      if (data.total) lines.push('活跃 ' + Object.keys(data.dates).length + ' 天，最活跃时段 ' + peak + ':00–' + (peak + 1) + ':00（北京时间）');
      else lines.push('这段时间内没有符合条件的已采集记录');
      let response = lines.join('\n');
      let timer;
      try {
        const days = [];
        const end = new Date((request.end - 1 + 28800) * 1000);
        for (let offset = 29; offset >= 0; offset--) {
          const date = new Date(end.getTime() - offset * 86400000);
          const key = date.toISOString().slice(0, 10).replaceAll('-', '');
          const count = data.dates[key] || 0;
          days.push({
            label: key.slice(4, 6) + '/' + key.slice(6), count,
            outside: Math.floor(date.getTime() / 1000) - 28800 < request.start
          });
        }
        const peakCount = Math.max(1, ...data.hours);
        const names = { text: '文字', image: '图片', face: '表情', mface: '动画表情', record: '语音', video: '视频', file: '文件', forward: '转发', card: '卡片', reply: '回复', at: '提及', poke: '戳一戳', other: '其他' };
        const image = await Promise.race([
          screenshot(heatmap ? 'stats-heatmap' : 'stats-overview', randomUUID(), {
            calendar: heatmap ? heatCalendar(request,data.bands) : null,
            target, range: request.range,
            filter: names[request.type] || request.type, data, days, scale: bodyScale(config.renderScale),
            hours: data.hours.map((n, h) => ({ h, height: Math.round(n / peakCount * 100) })),
            types: Object.entries(data.types).sort((a, b) => b[1] - a[1]).map(([key, n]) => ({ label: names[key] || key, n }))
          }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('渲染超时')), 15000); })
        ]);
        if (image) response = image;
      } catch (err) { log.w('发言概览卡降级为文字', err); }
      finally { clearTimeout(timer); }
      if (directToGroup) await send(response);
      else if (request.privateReply && e.message_type !== 'private') {
        try {
          const result = await e.bot.pickFriend(e.user_id).sendMsg(response);
          if (!result) throw new Error('私发未确认');
        } catch { await e.reply('私发统计失败，请检查与 Bot 的好友关系'); }
      } else await e.reply(response);
    } catch (err) {
      log.w('发言统计概览读取失败', err);
      await e.reply('暂时无法读取统计库，请主人用 #kh统计 查看采集状态');
    } finally { running--; }
    return true;
  }
}

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-14 13:10:08
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 17:10:22
 * @FilePath: /kh-plugin/services/message-stats/showcase.js
 * @Description: 发言统计 / 关系网的独立出图能力，供 KH 等其他指令复用。
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { randomUUID } from 'node:crypto';
import { screenshot } from '../../components/render.js';
import { pluginFooter } from '../../utils/footer.js';
import { attachMemberAvatars } from '../../utils/member-avatar.js';
import { log } from '../../utils/logger.js';
import { buildMemberStats } from './report.js';
import { buildFocusGraph, withMutualAvatars } from './relations.js';
import { buildWordCloud } from './wordcloud.js';

async function loadAvatars(ids) {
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

function relationRangeText(graph) {
  const format = value => new Date(value * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  if (!graph?.dataFrom || !graph?.dataTo) return '数据区间：暂无记录';
  return '数据区间：' + format(graph.dataFrom) + ' → ' + format(graph.dataTo);
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + '超时')), ms); })
  ]).finally(() => clearTimeout(timer));
}

// 个人发言统计卡（全部数据）
export async function renderMemberStatsImage(store, gid, userId, { groupName, config } = {}) {
  const report = buildMemberStats(store, gid, { days: null, userId, groupName });
  const cloud = await buildWordCloud(store, gid, { start: report.period.start, end: report.period.end, userId, config });
  report.fields.wordCloud = cloud;
  report.chartData.wordCloud = cloud;
  const avatars = await loadAvatars(report.avatarIds);
  report.fields.avatar = avatars.get(Number(userId))?.avatar || '';
  for (const item of report.fields.myInteractions) item.avatar = avatars.get(Number(item.id))?.avatar || '';
  for (const item of report.fields.interactionsToMe) item.avatar = avatars.get(Number(item.id))?.avatar || '';
  return withTimeout(screenshot('stats-member', randomUUID(), {
    ...report.fields,
    chartDataJson: JSON.stringify(report.chartData),
    footer: pluginFooter(),
    imgType: 'png'
  }), 20000, '个人发言统计渲染');
}

// 个人关系网（聚焦目标成员）
export async function renderMemberRelationImage(store, gid, userId, { limit = 15 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const graph = buildFocusGraph(store, gid, 0, now + 1, { focus: Number(userId), limit });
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
    const extras = await attachMemberAvatars([...extraIds].map(id => ({ id, name: String(id) }))).catch(() => []);
    for (const node of extras) avatarInfo.set(Number(node.id),
      { avatar: node.avatar || '', accentColor: node.accentColor || '' });
  }
  const mutual = withMutualAvatars(graph.mutual, avatarInfo);
  const name = graph.focusNames?.[0] || String(userId);
  return withTimeout(screenshot('stats-relation', randomUUID(), {
    target: '关系网 · ' + name,
    stats: relationRangeText(graph),
    total: graph.myTotal ?? graph.total,
    kinds: graph.myKinds ?? graph.kinds,
    people: graph.people,
    imgType: 'png',
    footer: pluginFooter(),
    nodes,
    lines: graph.lines,
    mutual
  }), 15000, '关系网渲染');
}

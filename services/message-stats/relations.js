/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-11 23:26:20
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-12 23:39:28
 * @FilePath: /kh-plugin/services/message-stats/relations.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { dateRange } from './query.js';

const DAY = 86400;
const RANGE_ARGS = /^(\d+天|本月|上月|一年|全部)$/;

// 解析 #kh关系 / #kh关系图 的参数：图、我、时间范围
export function parseRelationArgs(msg, now = Math.floor(Date.now() / 1000)) {
  const source = String(msg ?? '').trim();
  const graph = /^#?kh关系图/i.test(source);
  const args = source.replace(/^#?kh关系图?/i, '').trim().split(/\s+/).filter(Boolean);
  let mine = false;
  let members = null;
  let range = '30天';
  for (const arg of args) {
    if (arg === '我') mine = true;
    else if (RANGE_ARGS.test(arg)) range = arg;
    else if (/^\d+$/.test(arg)) {
      const value = Number(arg);
      if (value < 3 || value > 60) throw new Error('关系网人数须在 3 到 60 之间');
      members = value;
    } else throw new Error('用法：#kh关系[图] [我] [7天/30天/90天/一年/全部] [人数 3-60]');
  }
  const [start, end] = range === '全部' ? [0, now + 1] : dateRange(range, now);
  return { graph, mine, members, range: range === '全部' ? '全部记录' : range, start, end };
}

function nameOf(names, id) {
  return names.get(Number(id)) || String(id);
}


function pairKey(a, b) { return a + '>' + b; }

export function buildRelationBoard(store, gid, start, end, { me = null, limit = 10 } = {}) {
  const rows = store.mentionEdges(gid, start, end) || [];
  const names = store.memberNames(gid) || new Map();
  const pairs = new Map();
  const totals = new Map();
  const kinds = { at: 0, reply: 0 };
  for (const row of rows) {
    const from = Number(row.user_id), to = Number(row.target_id), n = Number(row.n) || 0;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from === to || n <= 0) continue;
    kinds[row.kind] = (kinds[row.kind] || 0) + n;
    const key = pairKey(from, to);
    pairs.set(key, (pairs.get(key) || 0) + n);
    const sender = totals.get(from) || { id: from, name: nameOf(names, from), in: 0, out: 0, senders: new Set(), targets: new Set() };
    sender.out += n; sender.targets.add(to);
    totals.set(from, sender);
    const target = totals.get(to) || { id: to, name: nameOf(names, to), in: 0, out: 0, senders: new Set(), targets: new Set() };
    target.in += n; target.senders.add(from);
    totals.set(to, target);
  }
  const total = [...pairs.values()].reduce((sum, n) => sum + n, 0);
  const all = [...totals.values()];
  const topTargets = all.filter(node => node.in > 0)
    .sort((a, b) => b.in - a.in || b.senders.size - a.senders.size || a.id - b.id)
    .slice(0, limit).map(node => ({ id: node.id, name: node.name, n: node.in, people: node.senders.size }));
  const topSenders = all.filter(node => node.out > 0)
    .sort((a, b) => b.out - a.out || b.targets.size - a.targets.size || a.id - b.id)
    .slice(0, limit).map(node => ({ id: node.id, name: node.name, n: node.out, people: node.targets.size }));
  const topEdges = [...pairs.entries()].map(([key, n]) => {
    const [from, to] = key.split('>').map(Number);
    return { from, to, fromName: nameOf(names, from), toName: nameOf(names, to), n };
  }).sort((a, b) => b.n - a.n || a.from - b.from || a.to - b.to).slice(0, limit);
  const mutual = [];
  const seen = new Set();
  for (const [key, n] of pairs) {
    const [from, to] = key.split('>').map(Number);
    if (from >= to) continue;
    const reverse = pairs.get(pairKey(to, from)) || 0;
    if (!reverse) continue;
    const pairKeyId = from + ':' + to;
    if (seen.has(pairKeyId)) continue;
    seen.add(pairKeyId);
    mutual.push({ a: from, b: to, aName: nameOf(names, from), bName: nameOf(names, to), nA: n, nB: reverse, n: n + reverse });
  }
  mutual.sort((a, b) => b.n - a.n || a.a - b.a || a.b - b.b);
  let mine = null;
  if (Number.isSafeInteger(Number(me)) && Number(me) > 0) {
    const id = Number(me);
    const node = totals.get(id);
    mine = {
      id, name: nameOf(names, id),
      received: (node?.senders.size ? [...node.senders].map(from => ({ id: from, name: nameOf(names, from), n: pairs.get(pairKey(from, id)) || 0 })) : [])
        .sort((a, b) => b.n - a.n || a.id - b.id).slice(0, limit),
      sent: (node?.targets.size ? [...node.targets].map(to => ({ id: to, name: nameOf(names, to), n: pairs.get(pairKey(id, to)) || 0 })) : [])
        .sort((a, b) => b.n - a.n || a.id - b.id).slice(0, limit),
      mutual: mutual.filter(item => item.a === id || item.b === id).map(item => ({
        id: item.a === id ? item.b : item.a,
        name: item.a === id ? item.bName : item.aName,
        mine: item.a === id ? item.nA : item.nB,
        theirs: item.a === id ? item.nB : item.nA,
        n: item.n
      })).slice(0, limit)
    };
  }
  return { total, people: all.length, edges: pairs.size, kinds, topTargets, topSenders, topEdges, mutual: mutual.slice(0, limit), mine };
}

export function formatRelationBoard(board, { mine = null, range = '30天' } = {}, title = '群友互动关系') {
  const lines = [title + ' · ' + range];
  if (!board.total) {
    lines.push('这段时间没有 @ 或回复记录');
    return lines.join('\n');
  }
  lines.push('共 ' + board.total + ' 次互动（@ ' + (board.kinds.at || 0) + ' · 回复 ' + (board.kinds.reply || 0) + '）· ' +
    board.people + ' 人参与');
  const block = (label, items, unit = '次') => {
    if (!items.length) return;
    lines.push(label + '：' + items.slice(0, 5).map((item, index) =>
      (index + 1) + '. ' + item.name + ' ' + item.n + unit).join(' · '));
  };
  if (board.mine) {
    block('@/回复我最多', board.mine.received);
    block('我最常互动', board.mine.sent);
    if (board.mine.mutual.length) {
      lines.push('互相关注：' + board.mine.mutual.slice(0, 3).map(item =>
        item.name + '（我→TA ' + item.mine + ' · TA→我 ' + item.theirs + '）').join(' · '));
    }
    if (!board.mine.received.length && !board.mine.sent.length) lines.push('这段时间还没有与你相关的 @/回复互动');
    return lines.join('\n');
  }
  block('最受关注', board.topTargets);
  block('最常互动别人', board.topSenders);
  if (board.mutual.length) {
    lines.push('最强的互相 @/回复：' + board.mutual.slice(0, 3).map(item =>
      item.aName + ' ↔ ' + item.bName + ' ' + item.n + ' 次').join(' · '));
  }
  if (!board.topTargets.length) lines.push('这段时间没有 @ 或回复记录');
  return lines.join('\n');
}

// 关系网模板数据：节点按互动量取前 N 人，边按方向聚合 @/回复次数。
// 布局、排线、配色全部由模板内联 JS 计算（见 resources/template/stats-relation.html）。
export function buildRelationGraph(store, gid, start, end, { limit = 30 } = {}) {
  const board = buildRelationBoard(store, gid, start, end, { limit: 999 });
  const names = store.memberNames(gid) || new Map();
  const directed = new Map();
  for (const row of store.mentionEdges(gid, start, end) || []) {
    const from = Number(row.user_id), to = Number(row.target_id), n = Number(row.n) || 0;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from === to || n <= 0) continue;
    const key = from + '>' + to;
    directed.set(key, (directed.get(key) || 0) + n);
  }
  const totals = new Map();
  for (const [key, n] of directed) {
    const [from, to] = key.split('>').map(Number);
    const sender = totals.get(from) || { id: from, name: nameOf(names, from), in: 0, out: 0 };
    sender.out += n; totals.set(from, sender);
    const target = totals.get(to) || { id: to, name: nameOf(names, to), in: 0, out: 0 };
    target.in += n; totals.set(to, target);
  }
  const nodes = [...totals.values()]
    .filter(node => node.in + node.out > 0)
    .sort((a, b) => (b.in + b.out) - (a.in + a.out) || a.id - b.id)
    .slice(0, Math.max(3, limit))
    .map((node, index) => ({
      id: node.id, name: node.name, index: index + 1,
      in: node.in, out: node.out, total: node.in + node.out
    }));
  const ids = new Set(nodes.map(node => node.id));
  const lines = [...directed.entries()].map(([key, n]) => {
    const [from, to] = key.split('>').map(Number);
    return { from, to, n };
  }).filter(line => ids.has(line.from) && ids.has(line.to))
    .sort((a, b) => b.n - a.n || a.from - b.from || a.to - b.to);
  return {
    total: board.total,
    people: board.people,
    kinds: board.kinds,
    nodes,
    lines,
    mutual: board.mutual.slice(0, 8)
  };
}

// CP 榜里的成员可能不在图的前 N 人内；用额外解析出的头像/主题色补齐 mutual，避免回退成纯色圆。
export function withMutualAvatars(mutual, avatars) {
  const lookup = avatars instanceof Map ? avatars : new Map(Object.entries(avatars || {}));
  const info = id => lookup.get(Number(id)) || lookup.get(String(id)) || null;
  return (Array.isArray(mutual) ? mutual : []).map(item => {
    const a = info(item.a), b = info(item.b);
    return {
      ...item,
      aAvatar: a?.avatar || '', aColor: a?.accentColor || '',
      bAvatar: b?.avatar || '', bColor: b?.accentColor || ''
    };
  });
}
// 个人关系网：目标成员固定在圆环左侧，外圈取与 TA 互动最多的前 N 人，并保留这些人之间的关联。
export function buildFocusGraph(store, gid, start, end, { focus, limit = 15 } = {}) {
  const focusId = Number(focus);
  if (!Number.isSafeInteger(focusId) || focusId <= 0) throw new Error('目标成员无效');
  const names = store.memberNames(gid) || new Map();
  const rows = store.mentionEdges(gid, start, end) || [];
  const directed = new Map();
  for (const row of rows) {
    const from = Number(row.user_id), to = Number(row.target_id), n = Number(row.n) || 0;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from === to || n <= 0) continue;
    const key = from + '>' + to;
    directed.set(key, (directed.get(key) || 0) + n);
  }
  const focusScore = new Map();
  for (const [key, n] of directed) {
    const [from, to] = key.split('>').map(Number);
    if (from === focusId) focusScore.set(to, (focusScore.get(to) || 0) + n);
    if (to === focusId) focusScore.set(from, (focusScore.get(from) || 0) + n);
  }
  const related = [...focusScore.entries()]
    .filter(([id]) => id !== focusId)
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, Math.max(2, Math.min(40, Number(limit) || 15)))
    .map(([id]) => id);
  const selected = new Set([focusId, ...related]);
  const lines = [...directed.entries()].map(([key, n]) => {
    const [from, to] = key.split('>').map(Number);
    return { from, to, n };
  }).filter(line => selected.has(line.from) && selected.has(line.to))
    .sort((a, b) => b.n - a.n || a.from - b.from || a.to - b.to);
  const totals = new Map();
  for (const line of lines) {
    const sender = totals.get(line.from) || { id: line.from, name: nameOf(names, line.from), in: 0, out: 0 };
    sender.out += line.n; totals.set(line.from, sender);
    const target = totals.get(line.to) || { id: line.to, name: nameOf(names, line.to), in: 0, out: 0 };
    target.in += line.n; totals.set(line.to, target);
  }
  const order = [focusId, ...related];
  const nodes = order.map((id, index) => {
    const node = totals.get(id) || { id, name: nameOf(names, id), in: 0, out: 0 };
    return {
      id, name: node.name, index: index + 1, focus: id === focusId ? 1 : 0,
      in: node.in, out: node.out, total: node.in + node.out
    };
  });
  const pairCount = new Map();
  for (const line of lines) pairCount.set(line.from + '>' + line.to, line.n);
  const mutual = [];
  const seen = new Set();
  for (const [key, n] of pairCount) {
    const [from, to] = key.split('>').map(Number);
    if (from >= to) continue;
    const reverse = pairCount.get(to + '>' + from) || 0;
    if (!reverse) continue;
    const id = from + ':' + to;
    if (seen.has(id)) continue;
    seen.add(id);
    mutual.push({ a: from, b: to, aName: nameOf(names, from), bName: nameOf(names, to), nA: n, nB: reverse, n: n + reverse });
  }
  mutual.sort((a, b) => b.n - a.n || a.a - b.a || a.b - b.b);
  const kinds = { at: 0, reply: 0 };
  for (const row of rows) {
    const from = Number(row.user_id), to = Number(row.target_id), n = Number(row.n) || 0;
    if (!selected.has(from) || !selected.has(to) || from === to) continue;
    kinds[row.kind] = (kinds[row.kind] || 0) + n;
  }
  let myOut = 0, myIn = 0;
  for (const line of lines) {
    if (line.from === focusId) myOut += line.n;
    if (line.to === focusId) myIn += line.n;
  }
  const myKinds = { at: 0, reply: 0 };
  for (const row of rows) {
    const from = Number(row.user_id), to = Number(row.target_id), n = Number(row.n) || 0;
    if (from !== focusId && to !== focusId) continue;
    if (from === to) continue;
    if (!selected.has(from) || !selected.has(to)) continue;
    myKinds[row.kind] = (myKinds[row.kind] || 0) + n;
  }
  return {
    focusId,
    focusName: nameOf(names, focusId),
    total: lines.reduce((sum, line) => sum + line.n, 0),
    people: nodes.length,
    kinds,
    myOut,
    myIn,
    myTotal: myOut + myIn,
    myKinds,
    nodes,
    lines,
    mutual
  };
}
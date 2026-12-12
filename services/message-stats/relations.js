/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-11 23:26:20
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-13 00:43:19
 * @FilePath: /kh-plugin/services/message-stats/relations.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { dateRange } from './query.js';

const RELATION_MAX_MEMBERS = 50;
const RANGE_ARGS = /^(\d+天|本月|上月|一年|全部)$/;
const GROUP_GRAPH_CMD = /^#?群关系(?:网|图)/;
const PERSONAL_GRAPH_CMD = /^#?(?:关系网|关系图)/;

// 解析 #关系图/网 与 #群关系图/网 的参数：模式、时间范围、图中人数
export function parseRelationGraphArgs(msg, now = Math.floor(Date.now() / 1000)) {
  const source = String(msg ?? '').trim();
  const mode = GROUP_GRAPH_CMD.test(source) ? 'group' : PERSONAL_GRAPH_CMD.test(source) ? 'focus' : null;
  if (!mode) throw new Error('用法：#关系图 [@成员] [7天/30天/全部] [人数]  或  #群关系图 [7天/30天/全部] [人数]');
  const rest = source.replace(mode === 'group' ? GROUP_GRAPH_CMD : PERSONAL_GRAPH_CMD, '')
    .replace(/\[CQ:[^\]]*\]/g, ' ')
    .trim();
  let range = '全部';
  let members = null;
  for (const arg of rest.split(/\s+/).filter(Boolean)) {
    if (RANGE_ARGS.test(arg)) range = arg;
    else if (/^\d+$/.test(arg)) {
      const value = Number(arg);
      if (value < 3 || value > RELATION_MAX_MEMBERS) {
        throw new Error('关系网人数须在 3 到 ' + RELATION_MAX_MEMBERS + ' 之间');
      }
      members = value;
    } else throw new Error('用法：#关系图 [@成员] [7天/30天/全部] [人数]  或  #群关系图 [7天/30天/全部] [人数]');
  }
  const [start, end] = range === '全部' ? [0, now + 1] : dateRange(range, now);
  return { mode, range: range === '全部' ? '全部数据' : range, members, start, end };
}

function timeRangeOf(rows) {
  let dataFrom = 0, dataTo = 0;
  for (const row of rows) {
    const start = Number(row.min_at ?? row.occurred_at) || 0;
    const end = Number(row.max_at ?? row.occurred_at) || 0;
    if (start && (!dataFrom || start < dataFrom)) dataFrom = start;
    if (end > dataTo) dataTo = end;
  }
  return { dataFrom, dataTo };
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
  const rows = store.mentionEdges(gid, start, end) || [];
  const directed = new Map();
  for (const row of rows) {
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
  const range = timeRangeOf(rows.filter(row => ids.has(Number(row.user_id)) && ids.has(Number(row.target_id))));
  return {
    total: board.total,
    people: board.people,
    kinds: board.kinds,
    nodes,
    lines,
    mutual: board.mutual.slice(0, 8),
    ...range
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
// 个人关系网：一个或多个目标成员均匀分布在圆环上，外圈取与目标互动最多的前 N 人，
// 并保留选中成员之间的全部关联。
export function buildFocusGraph(store, gid, start, end, { focus, focuses, limit = 15 } = {}) {
  const requested = Array.isArray(focuses) ? focuses : [focus];
  const focusIds = [...new Set(requested.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
  if (!focusIds.length) throw new Error('目标成员无效');
  const focusSet = new Set(focusIds);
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
    if (focusSet.has(from) && !focusSet.has(to)) focusScore.set(to, (focusScore.get(to) || 0) + n);
    if (focusSet.has(to) && !focusSet.has(from)) focusScore.set(from, (focusScore.get(from) || 0) + n);
  }
  const related = [...focusScore.entries()]
    .filter(([id]) => !focusSet.has(id))
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, Math.max(0, Math.min(45, Number(limit) || 15)))
    .map(([id]) => id);
  const selected = new Set([...focusIds, ...related]);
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
  const order = [...focusIds, ...related];
  const nodes = order.map((id, index) => {
    const node = totals.get(id) || { id, name: nameOf(names, id), in: 0, out: 0 };
    return {
      id, name: node.name, index: index + 1, focus: focusSet.has(id) ? 1 : 0,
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
  // KPI/饼图只统计「目标 ↔ 非目标」的互动（目标之间的内部互动只画线，不重复计入）
  const focusEdges = lines.filter(line => focusSet.has(line.from) !== focusSet.has(line.to));
  let myOut = 0, myIn = 0;
  for (const line of focusEdges) {
    if (focusSet.has(line.from)) myOut += line.n;
    else myIn += line.n;
  }
  const myKinds = { at: 0, reply: 0 };
  for (const row of rows) {
    const from = Number(row.user_id), to = Number(row.target_id), n = Number(row.n) || 0;
    if (from === to) continue;
    if (focusSet.has(from) === focusSet.has(to)) continue;
    if (!selected.has(from) || !selected.has(to)) continue;
    myKinds[row.kind] = (myKinds[row.kind] || 0) + n;
  }
  const range = timeRangeOf(rows.filter(row => selected.has(Number(row.user_id)) && selected.has(Number(row.target_id))));
  return {
    focusId: focusIds[0],
    focusIds,
    focusName: nameOf(names, focusIds[0]),
    focusNames: focusIds.map(id => nameOf(names, id)),
    total: lines.reduce((sum, line) => sum + line.n, 0),
    people: nodes.length,
    kinds: {
      at: rows.reduce((sum, row) => selected.has(Number(row.user_id)) && selected.has(Number(row.target_id)) && row.kind === 'at' ? sum + (Number(row.n) || 0) : sum, 0),
      reply: rows.reduce((sum, row) => selected.has(Number(row.user_id)) && selected.has(Number(row.target_id)) && row.kind === 'reply' ? sum + (Number(row.n) || 0) : sum, 0)
    },
    myOut,
    myIn,
    myTotal: myOut + myIn,
    myKinds,
    nodes,
    lines,
    mutual,
    ...range
  };
}
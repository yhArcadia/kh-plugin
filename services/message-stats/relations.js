/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-11 23:26:20
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-11 23:35:19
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
  let range = '30天';
  for (const arg of args) {
    if (arg === '我') mine = true;
    else if (RANGE_ARGS.test(arg)) range = arg;
    else throw new Error('用法：#kh关系 [图] [我] [7天/30天/90天/一年/全部]');
  }
  const [start, end] = range === '全部' ? [0, now + 1] : dateRange(range, now);
  return { graph, mine, range: range === '全部' ? '全部记录' : range, start, end };
}

function nameOf(names, id) {
  return names.get(Number(id)) || String(id);
}

function truncate(name, length = 7) {
  const chars = Array.from(String(name ?? ''));
  return chars.length > length ? chars.slice(0, length - 1).join('') + '…' : chars.join('');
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

// 简单力导向布局（确定性：固定随机种子 + 固定迭代次数），输出可直接渲染的 SVG 坐标
function layoutNodes(nodes, links, width, height, radii) {
  const count = nodes.length;
  const cx = width / 2, cy = height / 2;
  let seed = 20261211;
  const random = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
  const pos = nodes.map((_, index) => {
    const angle = (index / Math.max(1, count)) * Math.PI * 2 + random() * 0.6;
    const radius = Math.min(width, height) * 0.34 * (0.8 + random() * 0.4);
    return { x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius };
  });
  const indexOf = new Map(nodes.map((node, index) => [node.id, index]));
  const springs = links.map(link => ({ a: indexOf.get(link.from), b: indexOf.get(link.to), w: link.n }))
    .filter(spring => spring.a != null && spring.b != null);
  const k = Math.sqrt((width * height) / Math.max(1, count));
  for (let iter = 0; iter < 320; iter++) {
    const disp = pos.map(() => ({ x: 0, y: 0 }));
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) {
        let dx = pos[i].x - pos[j].x, dy = pos[i].y - pos[j].y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 0.01) { dx = 0.01 + random() * 0.01; dy = 0.01 + random() * 0.01; d2 = dx * dx + dy * dy; }
        const force = (k * k) / d2;
        disp[i].x += dx * force; disp[i].y += dy * force;
        disp[j].x -= dx * force; disp[j].y -= dy * force;
      }
    }
    for (const spring of springs) {
      let dx = pos[spring.a].x - pos[spring.b].x, dy = pos[spring.a].y - pos[spring.b].y;
      const distance = Math.max(0.01, Math.hypot(dx, dy));
      const force = (distance * distance) / k * (0.4 + Math.min(1, spring.w / 16));
      disp[spring.a].x -= dx / distance * force; disp[spring.a].y -= dy / distance * force;
      disp[spring.b].x += dx / distance * force; disp[spring.b].y += dy / distance * force;
    }
    const cooling = 12 * (1 - iter / 360);
    for (let i = 0; i < count; i++) {
      disp[i].x += (cx - pos[i].x) * 0.01;
      disp[i].y += (cy - pos[i].y) * 0.01;
      const distance = Math.max(0.01, Math.hypot(disp[i].x, disp[i].y));
      const step = Math.min(distance, cooling);
      pos[i].x = Math.min(width - 70, Math.max(70, pos[i].x + disp[i].x / distance * step));
      pos[i].y = Math.min(height - 70, Math.max(70, pos[i].y + disp[i].y / distance * step));
    }
  }
  // 节点重叠时做一次简单的分离（留出标签空间），保证渲染可读
  for (let iter = 0; iter < 80; iter++) {
    let moved = false;
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) {
        const dx = pos[j].x - pos[i].x, dy = pos[j].y - pos[i].y;
        const minimum = radii[i] + radii[j] + 26;
        const distance = Math.hypot(dx, dy);
        if (distance >= minimum) continue;
        moved = true;
        const push = (minimum - distance) / 2 + 0.5;
        const nx = distance < 0.01 ? 0.6 : dx / distance;
        const ny = distance < 0.01 ? 0.8 : dy / distance;
        pos[i].x -= nx * push; pos[i].y -= ny * push;
        pos[j].x += nx * push; pos[j].y += ny * push;
      }
    }
    for (let i = 0; i < count; i++) {
      pos[i].x = Math.min(width - 70, Math.max(70, pos[i].x));
      pos[i].y = Math.min(height - 80, Math.max(70, pos[i].y));
    }
    if (!moved) break;
  }
  return pos;
}

export function buildRelationGraph(store, gid, start, end, { limit = 30, minWeight = 2 } = {}) {
  const board = buildRelationBoard(store, gid, start, end, { limit: 999 });
  const width = 940, height = 620;
  const names = store.memberNames(gid) || new Map();
  const pairs = new Map();
  for (const row of store.mentionEdges(gid, start, end) || []) {
    const from = Number(row.user_id), to = Number(row.target_id), n = Number(row.n) || 0;
    if (from === to || n <= 0) continue;
    pairs.set(pairKey(from, to), (pairs.get(pairKey(from, to)) || 0) + n);
  }
  const totals = new Map();
  for (const [key, n] of pairs) {
    const [from, to] = key.split('>').map(Number);
    const sender = totals.get(from) || { id: from, name: nameOf(names, from), out: 0, in: 0 };
    sender.out += n; totals.set(from, sender);
    const target = totals.get(to) || { id: to, name: nameOf(names, to), out: 0, in: 0 };
    target.in += n; totals.set(to, target);
  }
  const ranked = [...totals.values()].sort((a, b) => (b.in + b.out) - (a.in + a.out) || a.id - b.id);
  const picked = ranked.slice(0, Math.max(2, limit));
  const ids = new Set(picked.map(node => node.id));
  const maxWeight = Math.max(1, ...[...pairs.values()]);
  const links = [...pairs.entries()].map(([key, n]) => {
    const [from, to] = key.split('>').map(Number);
    return { from, to, n, fromName: nameOf(names, from), toName: nameOf(names, to) };
  }).filter(link => ids.has(link.from) && ids.has(link.to) && link.n >= minWeight)
    .sort((a, b) => b.n - a.n || a.from - b.from || a.to - b.to).slice(0, 60);
  const maxTotal = Math.max(1, ...picked.map(node => node.in + node.out));
  const radii = picked.map(node => 10 + 18 * Math.sqrt((node.in + node.out) / maxTotal));
  const pos = layoutNodes(picked, links, width, height, radii);
  const nodes = picked.map((node, index) => ({
    id: node.id, name: node.name, index: index + 1,
    in: node.in, out: node.out, total: node.in + node.out,
    x: Math.round(pos[index].x * 10) / 10, y: Math.round(pos[index].y * 10) / 10,
    r: Math.round(radii[index] * 10) / 10
  }));
  const byId = new Map(nodes.map(node => [node.id, node]));
  const lines = links.map(link => {
    const from = byId.get(link.from), to = byId.get(link.to);
    const dx = to.x - from.x, dy = to.y - from.y;
    const distance = Math.max(1, Math.hypot(dx, dy));
    const width = Math.min(6, 1 + 5 * (link.n / maxWeight));
    return {
      from: link.from, to: link.to, fromName: link.fromName, toName: link.toName, n: link.n,
      x1: Math.round((from.x + dx / distance * (from.r + 3)) * 10) / 10,
      y1: Math.round((from.y + dy / distance * (from.r + 3)) * 10) / 10,
      x2: Math.round((to.x - dx / distance * (to.r + 8)) * 10) / 10,
      y2: Math.round((to.y - dy / distance * (to.r + 8)) * 10) / 10,
      width: Math.round(width * 10) / 10,
      opacity: Math.round((0.15 + 0.5 * (link.n / maxWeight)) * 100) / 100
    };
  });
  return {
    width, height,
    total: board.total, people: board.people,
    kinds: board.kinds,
    nodes, links, lines,
    topLinks: links.slice(0, 5).map(link => ({
      fromName: truncate(link.fromName, 8), toName: truncate(link.toName, 8), n: link.n
    })),
    topTargets: board.topTargets.slice(0, 8),
    topSenders: board.topSenders.slice(0, 8),
    mutual: board.mutual.slice(0, 5)
  };
}

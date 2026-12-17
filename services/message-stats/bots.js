/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-14 17:39:04
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 18:38:55
 * @FilePath: /kh-plugin/services/message-stats/bots.js
 * @Description: 人机名单（统计排除）
 *
 * 目的：把某些机器人账号从「排名 / 统计 / 关系网 / 词云」里摘掉，
 * 但消息、正文、头像、昵称、资料变化照常记录，其他功能不受影响。
 *
 * 名单来源两处：
 *   1) 官方机器人号段（自动）：
 *        3889000000-3889999999、4010000000-4019999999（QQ 官方机器人）
 *        2854000000-2854999999（腾讯官方服务号，如 Q群管家）
 *   2) 手动名单（data/message-stats-bots.json，指令维护）
 *
 * 查询侧统一用 notBotSql(column) 过滤；写入侧不做任何拦截。
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const OFFICIAL_BOT_RANGES = [
  [3889000000, 3889999999],
  [4010000000, 4019999999],
  [2854000000, 2854999999]
];

const defaultFile = fileURLToPath(new URL('../../data/message-stats-bots.json', import.meta.url));
let storeFile = defaultFile;
let cache = { mtime: null, list: [] };

// 测试用：改名单文件位置并清缓存
export function __setBotsFileForTests(file) {
  storeFile = file || defaultFile;
  cache = { mtime: null, list: [] };
}
export function __resetBotsCacheForTests() {
  cache = { mtime: null, list: [] };
}

function normalize(raw) {
  const bots = Array.isArray(raw?.bots) ? raw.bots : [];
  return bots.map(bot => ({
    id: Number(bot?.id),
    name: String(bot?.name ?? '').trim(),
    addedAt: Number(bot?.addedAt) || 0,
    addedBy: Number(bot?.addedBy) || 0
  })).filter(bot => Number.isSafeInteger(bot.id) && bot.id > 0);
}

export function manualBots() {
  let stat = null;
  try { stat = fs.statSync(storeFile); } catch {
    if (cache.mtime !== null) cache = { mtime: null, list: [] };
    return [];
  }
  if (stat.mtimeMs !== cache.mtime) {
    try {
      cache = { mtime: stat.mtimeMs, list: normalize(JSON.parse(fs.readFileSync(storeFile, 'utf8'))) };
    } catch {
      // 文件损坏时保留上一次成功解析的结果，避免统计查询直接清空
      cache = { mtime: stat.mtimeMs, list: cache.list };
    }
  }
  return cache.list.map(bot => ({ ...bot }));
}

export function manualBotIds() {
  return manualBots().map(bot => bot.id);
}

function writeList(list) {
  fs.mkdirSync(path.dirname(storeFile), { recursive: true });
  const temp = storeFile + '.tmp-' + process.pid;
  fs.writeFileSync(temp, JSON.stringify({ bots: list }, null, 2) + '\n');
  fs.renameSync(temp, storeFile);
  cache = { mtime: null, list };
}

export function addBotAccounts(entries, { by = 0, now = Date.now() } = {}) {
  const list = manualBots();
  const exists = new Set(list.map(bot => bot.id));
  const added = [], existed = [];
  for (const entry of entries) {
    const id = Number(entry?.id);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    if (exists.has(id)) { existed.push(id); continue; }
    exists.add(id);
    list.push({ id, name: String(entry?.name ?? '').trim(), addedAt: now, addedBy: Number(by) || 0 });
    added.push(id);
  }
  if (added.length) writeList(list);
  return { added, existed };
}

export function removeBotAccounts(ids) {
  const list = manualBots();
  const drop = new Set(ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0));
  const removed = list.filter(bot => drop.has(bot.id)).map(bot => bot.id);
  const missing = [...drop].filter(id => !removed.includes(id));
  if (removed.length) writeList(list.filter(bot => !drop.has(bot.id)));
  return { removed, missing };
}

export function isOfficialBot(id) {
  const value = Number(id);
  if (!Number.isSafeInteger(value) || value <= 0) return false;
  return OFFICIAL_BOT_RANGES.some(([low, high]) => value >= low && value <= high);
}

export function isExcludedUin(id) {
  if (isOfficialBot(id)) return true;
  const value = Number(id);
  return Number.isSafeInteger(value) && value > 0 && manualBotIds().includes(value);
}

// 生成 SQL 过滤片段；列名只来自代码常量，名单 ID 已校验为整数
export function notBotSql(column, includeIds = []) {
  const parts = OFFICIAL_BOT_RANGES.map(([low, high]) => column + ' BETWEEN ' + low + ' AND ' + high);
  const ids = manualBotIds();
  if (ids.length) parts.push(column + ' IN (' + ids.join(',') + ')');
  let sql = 'NOT (' + parts.join(' OR ') + ')';
  // 显式点名查询的人机（如 #发言统计 @机器人）单独放行，只影响这一条查询
  const include = [...new Set((Array.isArray(includeIds) ? includeIds : [includeIds])
    .map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
  if (include.length) sql = '(' + sql + ' OR ' + column + ' IN (' + include.join(',') + '))';
  return sql;
}

// 名单签名：词云缓存键要用，名单变化后缓存自动失效
export function exclusionSignature() {
  const ids = manualBotIds().sort((a, b) => a - b);
  return OFFICIAL_BOT_RANGES.map(range => range.join('-')).join('|') + '#' + ids.join(',');
}

const MOSAIC_CELL = 4;
const MOSAIC_ROWS = 3;
const MOSAIC_ROW_PALETTES = [
  ['#cdd8e4', '#dbe4ee', '#e6edf5', '#eef3f8', '#f4f7fb', '#c3d0de'],
  ['#b8c6d6', '#c8d4e1', '#d6e0eb', '#e3eaf2', '#edf2f8', '#c0cedc'],
  ['#c7d3e0', '#d6e0eb', '#e2e9f2', '#ecf1f7', '#f4f7fb', '#bdcbd9']
];

// 基于 QQ 号的不可逆哈希生成专属像素马赛克块，宽度随位数自适应
export function buildQqMosaic(id) {
  const digits = String(id ?? '').replace(/\D/g, '');
  const len = Math.max(5, Math.min(12, digits.length || 10));
  const cols = Math.max(9, Math.min(22, Math.round(len * 1.8)));
  const cells = [];
  for (let row = 0; row < MOSAIC_ROWS; row++) {
    const digest = crypto.createHash('sha256').update('kh-qq-mosaic:v1:' + digits + ':' + row).digest();
    const palette = MOSAIC_ROW_PALETTES[row];
    let prev = -1;
    for (let col = 0; col < cols; col++) {
      let pick = digest[col] % palette.length;
      if (pick === prev) pick = (pick + 1 + (digest[(col + 13) % digest.length] % (palette.length - 1))) % palette.length;
      prev = pick;
      cells.push({ x: col * MOSAIC_CELL, y: row * MOSAIC_CELL, fill: palette[pick] });
    }
  }
  return { width: cols * MOSAIC_CELL, height: MOSAIC_ROWS * MOSAIC_CELL, cells };
}

// 构造人机名单展示行；群聊中不在当前群（或无法确认群成员）的账号隐藏 QQ 号用于打码展示
export function buildBotViewRows(list, { gid = 0, names = new Map(), groupMemberIds = null, formatDay = () => '' } = {}) {
  const hasGroup = Number.isSafeInteger(Number(gid)) && Number(gid) > 0;
  const memberSet = groupMemberIds instanceof Set ? groupMemberIds : null;
  return (Array.isArray(list) ? list : []).map((bot, index) => {
    const id = Number(bot.id);
    const name = names.get(id) || bot.name || '未知昵称';
    const masked = hasGroup && !(memberSet && memberSet.has(id));
    return {
      index: index + 1,
      id,
      displayId: masked ? '' : String(id),
      mosaic: masked ? buildQqMosaic(id) : null,
      name,
      initial: name.slice(0, 1) || '?',
      added: formatDay(bot.addedAt),
      masked
    };
  });
}

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-13 21:01:03
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-13 23:13:58
 * @FilePath: /kh-plugin/services/message-stats/wordcloud-dict.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultFile = fileURLToPath(new URL('../../data/wordcloud-dict.json', import.meta.url));
let storeFile = defaultFile;
let cache = { mtime: null, data: { stopWords: [], customWords: [] } };

export const DICT_LIMIT = 500;
export const DICT_KINDS = ['stop', 'custom'];

export function __setDictFileForTests(file) {
  storeFile = file || defaultFile;
  cache = { mtime: null, data: { stopWords: [], customWords: [] } };
}

function normalizeList(value) {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const word = String(item ?? '').trim();
    if (!word || seen.has(word)) continue;
    seen.add(word);
    out.push(word);
  }
  return out;
}

function read() {
  let stat = null;
  try { stat = fs.statSync(storeFile); } catch {
    if (cache.mtime !== null) cache = { mtime: null, data: { stopWords: [], customWords: [] } };
    return cache.data;
  }
  if (stat.mtimeMs !== cache.mtime) {
    try {
      const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      cache = { mtime: stat.mtimeMs, data: { stopWords: normalizeList(raw?.stopWords), customWords: normalizeList(raw?.customWords) } };
    } catch {
      cache = { mtime: stat.mtimeMs, data: cache.data };
    }
  }
  return cache.data;
}

function write(data) {
  fs.mkdirSync(path.dirname(storeFile), { recursive: true });
  const temp = storeFile + '.tmp-' + process.pid;
  fs.writeFileSync(temp, JSON.stringify({ stopWords: data.stopWords, customWords: data.customWords }, null, 2) + '\n');
  fs.renameSync(temp, storeFile);
  cache = { mtime: null, data };
}

export function dictWords(kind) {
  const data = read();
  const list = kind === 'custom' ? data.customWords : data.stopWords;
  return [...list];
}

export function dictCounts() {
  const data = read();
  return { stop: data.stopWords.length, custom: data.customWords.length };
}

export function dictSignature() {
  const data = read();
  return data.stopWords.join('\u0001') + '\u0002' + data.customWords.join('\u0001');
}

// 校验并规范化词条：中文/字母/数字，1-20 字；英文统一小写
export function normalizeWord(input, kind = 'stop') {
  const word = String(input ?? '').trim();
  if (!word) return { ok: false, reason: '空词条' };
  if (word.length > 20) return { ok: false, reason: '太长' };
  if (!/^[\u4e00-\u9fffA-Za-z0-9_]+$/.test(word)) return { ok: false, reason: '含非法字符' };
  const normalized = /^[A-Za-z0-9_]+$/.test(word) ? word.toLowerCase() : word;
  if (normalized.length < 2) return { ok: false, reason: '至少 2 个字' };
  if (kind === 'custom' && normalized.length > 12) return { ok: false, reason: '专有词最长 12 字' };
  return { ok: true, word: normalized };
}

export function addDictWords(kind, inputs) {
  const data = read();
  const key = kind === 'custom' ? 'customWords' : 'stopWords';
  const list = [...data[key]];
  const seen = new Set(list);
  const added = [], existed = [], rejected = [];
  for (const input of inputs) {
    const result = normalizeWord(input, kind);
    if (!result.ok) { rejected.push({ word: String(input ?? '').trim(), reason: result.reason }); continue; }
    if (seen.has(result.word)) { existed.push(result.word); continue; }
    if (list.length >= DICT_LIMIT) { rejected.push({ word: result.word, reason: '已达上限 ' + DICT_LIMIT }); continue; }
    seen.add(result.word);
    list.push(result.word);
    added.push(result.word);
  }
  if (added.length) write({ ...data, [key]: list });
  return { added, existed, rejected };
}

export function removeDictWords(kind, inputs) {
  const data = read();
  const key = kind === 'custom' ? 'customWords' : 'stopWords';
  const drop = new Set();
  const missing = [];
  for (const input of inputs) {
    const result = normalizeWord(input, kind);
    const word = result.ok ? result.word : String(input ?? '').trim().toLowerCase();
    if (!data[key].includes(word)) { missing.push(word); continue; }
    drop.add(word);
  }
  const removed = data[key].filter(word => drop.has(word));
  if (removed.length) write({ ...data, [key]: data[key].filter(word => !drop.has(word)) });
  return { removed, missing };
}

const WORD_PREFIX = /^#?(?:kh)?词云(?:排除词|专有词)\s*/;
const WORD_ACTION = /^(添加|增加|加入|加|新增|删除|移除|删|去掉)\s*([\s\S]*)$/;

// 解析「词云排除词/专有词 [添加|删除] 词…」；不带动作时视为查看
export function parseWordCommand(msg) {
  const text = String(msg ?? '').replace(WORD_PREFIX, '').trim();
  const match = text.match(WORD_ACTION);
  if (!match) return { action: 'view', words: [] };
  const action = ['添加', '增加', '加入', '加', '新增'].includes(match[1]) ? 'add' : 'remove';
  const words = match[2].split(/[\s,，、]+/).map(word => word.trim()).filter(Boolean);
  return { action, words };
}
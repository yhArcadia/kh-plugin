/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-01 18:40:00
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-02 22:02:15
 * @FilePath: /kh-plugin/services/message-stats/fulltext.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { log } from '../../utils/logger.js';

export const FULLTEXT_HASH = 'cbe55285a2a887107246c4d8b540bdeb3e7c18d4180588ec1c2991ee6014de25';
export const FULLTEXT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data/fulltext.txt');

const CACHE_MS = 5000;
let override;
let cached = { at: 0, mtime: -1, ok: false };
let warnedMismatch = false;

export function normalizeConsentText(text) {
  return String(text).replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
}

export function consentHash(text) {
  return createHash('sha256').update(normalizeConsentText(text), 'utf8').digest('hex');
}

export function checkFulltextFile(file = FULLTEXT_PATH, hash = FULLTEXT_HASH) {
  try {
    return consentHash(fs.readFileSync(file, 'utf8')) === hash;
  } catch {
    return false;
  }
}

export function isFulltextEnabled() {
  if (override !== undefined) return override;
  const now = Date.now();
  if (now - cached.at < CACHE_MS) return cached.ok;
  cached.at = now;
  try {
    cached.mtime = fs.statSync(FULLTEXT_PATH).mtimeMs;
    cached.ok = checkFulltextFile();
    if (cached.ok) warnedMismatch = false;
    else if (!warnedMismatch) {
      warnedMismatch = true;
      try { log.w('正文授权文件内容与授权文案不一致，正文保存未启用：' + FULLTEXT_PATH); } catch { /* ignore */ }
    }
  } catch {
    cached.mtime = -1;
    cached.ok = false;
  }
  return cached.ok;
}

export function __setFulltextEnabledForTests(value) {
  override = value;
}

export function __resetFulltextForTests() {
  override = undefined;
  cached = { at: 0, mtime: -1, ok: false };
}
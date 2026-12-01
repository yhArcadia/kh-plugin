/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-01 18:40:17
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-01 19:07:25
 * @FilePath: /kh-plugin/services/message-stats/fulltext.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const FULLTEXT_VERSION = 1;
export const FULLTEXT_HASH = '80b1ebbe06e4b82199be901e7a94b8117f9aa3b9cb54bc298608e41e3b68011a';
export const FULLTEXT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../tests/fulltext.txt');

const CACHE_MS = 5000;
let override;
let cached = { at: 0, mtime: -1, ok: false };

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

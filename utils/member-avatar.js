/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-12 20:01:00
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-12 20:12:59
 * @FilePath: /kh-plugin/utils/member-avatar.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { decodeSafeUid } from './uid-encoder.js';
import { extractImageTheme } from './image-theme.js';
import { loadSharp } from './sharp-loader.js';
import { log } from './logger.js';
import fetch from 'node-fetch';

const HEAD_EXT = /\.(?:jpe?g|png|webp)$/i;
const INDEX_TTL = 10 * 60 * 1000;
const AVATAR_CACHE_LIMIT = 512;
const AVATAR_SIZE = 96;
const FALLBACK_AVATAR_TTL = 10 * 60 * 1000;
const fallbackAvatarCache = new Map();

const indexCache = { directory: '', at: 0, promise: null };
const avatarCache = new Map();

// 头像目录来自 components/paths.js；延迟动态导入，避免测试环境缺少 Yunzai 配置时无法加载本模块。
async function defaultHeadsDir() {
  const { headsDir } = await import('../components/paths.js');
  return headsDir;
}

// 头像文件名：`<uid>_<headtime>.jpg`；历史版本可能是 `<gid>_<uid>_<headtime>.jpg`
export function parseHeadFileName(fileName) {
  if (!HEAD_EXT.test(String(fileName))) return null;
  const base = String(fileName).replace(HEAD_EXT, '');
  const parts = base.split('_');
  if (parts.length < 2) return null;
  const headtime = Number(parts[parts.length - 1]);
  if (!Number.isSafeInteger(headtime) || headtime <= 0) return null;
  const encodedUid = parts.length >= 3 ? parts[1] : parts[0];
  const uid = String(decodeSafeUid(encodedUid) || '');
  if (!uid) return null;
  return { uid, headtime };
}

export async function buildHeadIndex(directory) {
  if (!directory) directory = await defaultHeadsDir();
  const entries = await fsp.readdir(directory, { withFileTypes: true });
  const map = new Map();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const parsed = parseHeadFileName(entry.name);
    if (!parsed) continue;
    const previous = map.get(parsed.uid);
    if (!previous || parsed.headtime > previous.headtime) {
      map.set(parsed.uid, { ...parsed, path: path.join(directory, entry.name) });
    }
  }
  return map;
}

export async function getHeadIndex(directory) {
  if (!directory) directory = await defaultHeadsDir();
  const fresh = indexCache.promise && indexCache.directory === directory && Date.now() - indexCache.at < INDEX_TTL;
  if (fresh) return indexCache.promise;
  if (indexCache.promise && indexCache.directory === directory) return indexCache.promise;
  indexCache.directory = directory;
  indexCache.at = Date.now();
  indexCache.promise = buildHeadIndex(directory).catch(err => {
    indexCache.promise = null;
    throw err;
  });
  return indexCache.promise;
}

function detectImageMime(buffer, filename = '') {
  const b = buffer.subarray(0, 12);
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (b.subarray(0, 3).toString() === 'GIF') return 'image/gif';
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  return '';
}

// 没有 sharp 时直接用原图 DataURL，至少头像还能显示；sharp 可用时仍压缩到 96px
async function toAvatarDataUrl(buffer, sharp, filename = '', extraMime = '') {
  if (sharp) {
    try {
      const resized = await sharp(buffer).rotate().resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'cover' })
        .jpeg({ quality: 82 }).toBuffer();
      return 'data:image/jpeg;base64,' + resized.toString('base64');
    } catch (err) {
      log.d('关系网头像缩放失败，改用原图: ' + (err?.message ?? err));
    }
  }
  const mime = detectImageMime(buffer, filename) || extraMime || 'image/jpeg';
  return 'data:' + mime + ';base64,' + buffer.toString('base64');
}

// 本地历史头像库里没有这个人时，兜底拉取当前 QQ 头像（内存缓存 10 分钟）
async function fetchCurrentAvatar(uid, sharp) {
  const id = String(uid ?? '');
  if (!/^\d{5,}$/.test(id)) return null;
  const cached = fallbackAvatarCache.get(id);
  if (cached && Date.now() - cached.at < FALLBACK_AVATAR_TTL) return cached.value;
  try {
    const response = await fetch('https://q1.qlogo.cn/g?b=qq&s=100&nk=' + encodeURIComponent(id));
    if (!response.ok) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length) return null;
    const contentType = String(response.headers.get('content-type') || '');
    const magic = detectImageMime(buffer);
    if (!magic && !contentType.startsWith('image/')) return null;
    const avatar = await toAvatarDataUrl(buffer, sharp, '.jpg', contentType.split(';')[0]);
    const value = { avatar };
    if (fallbackAvatarCache.size >= AVATAR_CACHE_LIMIT) fallbackAvatarCache.clear();
    fallbackAvatarCache.set(id, { at: Date.now(), value });
    return value;
  } catch (err) {
    log.d('关系网当前头像兜底失败: ' + (err?.message ?? err));
    return null;
  }
}

async function enrichNode(node, index, sharp) {
  try {
    const file = index.get(String(node.id));
    if (!file) {
      const fallback = await fetchCurrentAvatar(node.id, sharp);
      return fallback ? { ...node, ...fallback } : node;
    }
    const cacheKey = file.path + ':' + file.headtime + ':' + AVATAR_SIZE;
    const cached = avatarCache.get(cacheKey);
    if (cached) return { ...node, ...cached };
    const buffer = await fsp.readFile(file.path);
    let accentColor = '';
    if (sharp) {
      try {
        const theme = await extractImageTheme(buffer, {
          fallback: { accentColor: '', outlineColor: '', surfaceColor: '', borderColor: '' }
        });
        accentColor = typeof theme?.accentColor === 'string' ? theme.accentColor : '';
      } catch (err) {
        log.d('关系网主题色提取失败: ' + (err?.message ?? err));
      }
    }
    const avatar = await toAvatarDataUrl(buffer, sharp, file.path);
    const value = { avatar, accentColor };
    if (avatarCache.size >= AVATAR_CACHE_LIMIT) avatarCache.clear();
    avatarCache.set(cacheKey, value);
    return { ...node, ...value };
  } catch (err) {
    log.d('关系网头像加载跳过: ' + (err?.message ?? err));
    const fallback = await fetchCurrentAvatar(node.id, sharp);
    return fallback ? { ...node, ...fallback } : node;
  }
}

// 为关系网节点补上头像 DataURL 与头像主题色；任何失败都退回「首字彩色圆」方案。
export async function attachMemberAvatars(nodes, options = {}) {
  if (!Array.isArray(nodes) || !nodes.length) return nodes;
  const { concurrency = 4 } = options;
  let directory = options.directory;
  try {
    if (!directory) directory = await defaultHeadsDir();
  } catch (err) {
    log.w('关系网头像目录不可用，尝试当前头像兜底', err);
    directory = '';
  }
  let index = new Map();
  try {
    if (directory) index = await getHeadIndex(directory);
  } catch (err) {
    log.w('关系网头像索引读取失败，尝试当前头像兜底', err);
  }
  const sharp = await loadSharp().catch(() => null);
  const result = new Array(nodes.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < nodes.length) {
      const position = cursor++;
      result[position] = await enrichNode(nodes[position], index, sharp);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, nodes.length) }, worker));
  return result;
}

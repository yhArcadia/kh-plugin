/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-14 19:47:50
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 21:26:04
 * @FilePath: /kh-plugin/utils/kh-message-tracker.js
 * @Description: 记录kh插件自己发出的消息id，供表情回应 / 引用回复撤回使用
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

const TRACK_TTL_SEC = 86400; // 记录保留 24 小时；群主/管理员可撤回更早的消息，普通身份仍受 QQ 撤回时限约束
const TRACK_STATE = Symbol('khReplyTracking');

export function trackKey(config, messageId) {
  return `${config.redisPrefix}:khm:${messageId}`;
}

export function extractMessageIds(result) {
  const ids = [];
  const add = value => {
    if (Array.isArray(value)) { for (const item of value) add(item); return; }
    const text = String(value ?? '').trim();
    if (text && /^-?\d+$/.test(text) && !ids.includes(text)) ids.push(text);
  };
  const visit = (value, depth) => {
    if (value == null || depth > 4) return;
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
    if (typeof value !== 'object') return;
    if (value.message_id != null) add(value.message_id);
    if (value.data != null) visit(value.data, depth + 1);
  };
  visit(result, 0);
  return ids;
}

export function recordReplyResult(e, result, config) {
  try {
    const gid = Number(e?.group_id);
    if (!Number.isSafeInteger(gid) || gid <= 0 || typeof redis === 'undefined' || !redis?.set) return [];
    const ids = extractMessageIds(result);
    for (const id of ids) {
      Promise.resolve(redis.set(trackKey(config, id), JSON.stringify({ gid, at: Math.floor(Date.now() / 1000) }),
        { EX: TRACK_TTL_SEC })).catch(() => {});
    }
    return ids;
  } catch { return []; }
}

// 在本插件命令执行期间临时包裹 e.reply，拿到 message_id 后恢复（只跟踪 kh 自己的回复）
export function beginReplyTracking(e, config) {
  if (!e || typeof e.reply !== 'function' || !config) return () => {};
  let state = e[TRACK_STATE];
  if (!state) {
    state = { depth: 0, original: e.reply, wrapper: null };
    state.wrapper = async function (...args) {
      const result = await state.original.apply(e, args);
      recordReplyResult(e, result, config);
      return result;
    };
    Object.defineProperty(e, TRACK_STATE, { value: state, configurable: true });
    e.reply = state.wrapper;
  }
  state.depth++;
  return () => {
    state.depth = Math.max(0, state.depth - 1);
    if (state.depth === 0) {
      e.reply = state.original;
      try { delete e[TRACK_STATE]; } catch { /* ignore */ }
    }
  };
}

export async function isTrackedKhMessage(config, gid, messageId) {
  try {
    if (typeof redis === 'undefined' || !redis?.get) return false;
    const raw = await redis.get(trackKey(config, String(messageId)));
    if (!raw) return false;
    const data = JSON.parse(raw);
    return Number(data?.gid) === Number(gid);
  } catch { return false; }
}

export async function recallTrackedMessage(e, messageId) {
  try {
    let res;
    if (typeof e?.group?.recallMsg === 'function') res = await e.group.recallMsg(messageId);
    else if (typeof e?.bot?.sendApi === 'function') res = await e.bot.sendApi('delete_msg', { message_id: messageId });
    else return false;
    if (res instanceof Error) return false;
    if (Array.isArray(res)) {
      for (const item of res) if (item instanceof Error || item?.error || item?.status === 'failed') return false;
      return true;
    }
    if (res?.error || res?.status === 'failed') return false;
    return true;
  } catch { return false; }
}

// 撤回失败时戳一戳触发者；框架/协议不支持时静默忽略
export async function pokeUser(e, userId) {
  try {
    const gid = Number(e?.group_id);
    const uid = Number(userId);
    if (!Number.isSafeInteger(gid) || gid <= 0 || !Number.isSafeInteger(uid) || uid <= 0) return false;
    if (typeof e?.bot?.sendApi !== 'function') return false;
    await e.bot.sendApi('send_poke', { group_id: gid, user_id: uid });
    return true;
  } catch { return false; }
}

const adminCache = new Map();

// 机器人是否群主/管理员（撤回他人消息需要该权限）
export async function botCanRecallOthers(e) {
  try {
    const gid = Number(e?.group_id);
    const self = Number(e?.self_id ?? e?.bot?.uin);
    if (!Number.isSafeInteger(gid) || gid <= 0 || !Number.isSafeInteger(self) || self <= 0) return false;
    const cacheKey = gid + ':' + self;
    const cached = adminCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 60000) return cached.ok;
    if (typeof e?.bot?.sendApi !== 'function') return false;
    const info = await e.bot.sendApi('get_group_member_info', { group_id: gid, user_id: self });
    const role = String(info?.role ?? info?.data?.role ?? '');
    const ok = role === 'admin' || role === 'owner';
    adminCache.set(cacheKey, { at: Date.now(), ok });
    return ok;
  } catch { return false; }
}

export function __resetTrackingCachesForTests() {
  adminCache.clear();
}

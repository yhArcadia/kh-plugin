/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-23 16:08:53
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-23 19:30:00
 * @FilePath: /kh-plugin/services/poke/logic.js
 * @Description: 拍一拍筛选、群/目标资格判定与双冷却状态机
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

const MAX_SEEN_MESSAGE_IDS = 500;
const MAX_POKER_COOLDOWNS = 5000;
const MAX_TARGET_COOLDOWNS = 10000;
const MAX_TRACKED_GROUPS = 2000;
const MAX_PENDING_RESERVATIONS = 1000;
const POKER_PRUNE_AGE_MS = 24 * 3600 * 1000;
const TARGET_PRUNE_AGE_MS = 7 * 24 * 3600 * 1000;

/** 取当前保留记录中最早的 earliestCount 条与最近的 latestCount 条（按下标去重）。 */
export function selectPokeHistory(history, earliestCount, latestCount) {
  const list = Array.isArray(history) ? history : [];
  const total = list.length;
  const earliest = Math.min(total, Math.max(0, Math.floor(Number(earliestCount) || 0)));
  const latest = Math.min(total, Math.max(0, Math.floor(Number(latestCount) || 0)));
  const indices = [];
  const seen = new Set();
  for (let i = 0; i < earliest; i++) {
    indices.push(i);
    seen.add(i);
  }
  for (let i = Math.max(earliest, total - latest); i < total; i++) {
    if (!seen.has(i)) indices.push(i);
  }
  indices.sort((a, b) => a - b);
  return {
    total,
    earliestCount: earliest,
    latestCount: latest,
    omitted: total - indices.length,
    items: indices.map(index => ({ index, record: list[index] }))
  };
}

/** 是否对指定群启用拍一拍（需同时通过拍一拍群列表与插件既有群策略）。 */
export function isPokeGroupEligible(gid, config, isGroupAllowed) {
  if (!config || !config.pokeEnabled) return false;
  const groupId = Number(gid);
  if (!Number.isSafeInteger(groupId) || groupId <= 0) return false;
  const pokeGroups = Array.isArray(config.pokeGroups) ? config.pokeGroups.map(Number) : [];
  if (pokeGroups.length > 0 && !pokeGroups.includes(groupId)) return false;
  if (typeof isGroupAllowed === 'function' && !isGroupAllowed(groupId, config)) return false;
  const divingGroups = Array.isArray(config.divingGroups) ? config.divingGroups.map(Number) : [];
  if (divingGroups.includes(groupId)) return false;
  return true;
}

/** 被拍者是否允许触发拍一拍（跳过用户黑名单）。 */
export function isPokeTargetAllowed(target, config) {
  const uid = Number(target);
  if (!Number.isSafeInteger(uid) || uid <= 0) return false;
  const blacklist = Array.isArray(config?.userBlacklist) ? config.userBlacklist.map(Number) : [];
  return !blacklist.includes(uid);
}

export function createPokeState() {
  /** gid -> { seq, seen:Set<string>, order:string[] } */
  const groups = new Map();
  /** `${gid}:${targetUid}` -> { at, seq, token } */
  const targetCooldowns = new Map();
  /** `${gid}:${pokerUid}` -> { at, token } */
  const pokerCooldowns = new Map();
  /** token -> { targetKey, pokerKey, prevTarget, prevPoker } */
  const pendingReservations = new Map();
  let tokenSeq = 0;

  function groupState(gid) {
    let state = groups.get(gid);
    if (state) {
      // 刷新 LRU 顺序，避免活跃群被淘汰
      groups.delete(gid);
      groups.set(gid, state);
      return state;
    }
    state = { seq: 0, seen: new Set(), order: [] };
    groups.set(gid, state);
    while (groups.size > MAX_TRACKED_GROUPS) {
      const oldestGid = groups.keys().next().value;
      groups.delete(oldestGid);
    }
    return state;
  }

  function trackMessage(gid, messageId) {
    const groupId = Number(gid);
    if (!Number.isSafeInteger(groupId) || groupId <= 0) return false;
    const state = groupState(groupId);
    if (messageId !== undefined && messageId !== null && messageId !== '') {
      const key = String(messageId);
      if (state.seen.has(key)) return false;
      state.seen.add(key);
      state.order.push(key);
      while (state.order.length > MAX_SEEN_MESSAGE_IDS) {
        state.seen.delete(state.order.shift());
      }
    }
    state.seq += 1;
    return true;
  }

  function messageCount(gid) {
    return groups.get(Number(gid))?.seq ?? 0;
  }

  /**
   * 原子地检查并占用两把冷却。返回本次出图的 token（正整数）才应继续渲染/发送；
   * 被任一冷却拦截时返回 0，且不会修改任何状态。
   * 渲染或发送失败时应调用 rollback(token) 释放预占；发送成功后调用 commit(token)。
   */
  function tryReserve({ gid, poker, target, now = Date.now(), cooldownSeconds = 30, cooldownMessages = 10 }) {
    const groupId = Number(gid);
    const pokerUid = Number(poker);
    const targetUid = Number(target);
    if (![groupId, pokerUid, targetUid].every(Number.isSafeInteger)) return 0;
    if (groupId <= 0 || pokerUid <= 0 || targetUid <= 0) return 0;

    const cooldownMs = Math.max(0, Number(cooldownSeconds) || 0) * 1000;
    const minMessages = Math.max(0, Number(cooldownMessages) || 0);
    const seq = messageCount(groupId);
    const targetKey = `${groupId}:${targetUid}`;
    const pokerKey = `${groupId}:${pokerUid}`;

    const prevTarget = targetCooldowns.get(targetKey);
    if (prevTarget) {
      const timeOk = cooldownMs <= 0 || now - prevTarget.at > cooldownMs;
      const messagesOk = minMessages <= 0 || seq - prevTarget.seq > minMessages;
      if (!timeOk || !messagesOk) return 0;
    }

    const prevPoker = pokerCooldowns.get(pokerKey);
    if (prevPoker !== undefined && cooldownMs > 0 && now - prevPoker.at <= cooldownMs) return 0;

    const token = ++tokenSeq;
    targetCooldowns.delete(targetKey);
    targetCooldowns.set(targetKey, { at: now, seq, token });
    pokerCooldowns.delete(pokerKey);
    pokerCooldowns.set(pokerKey, { at: now, token });
    pendingReservations.set(token, { targetKey, pokerKey, prevTarget, prevPoker });

    if (pendingReservations.size > MAX_PENDING_RESERVATIONS) {
      const oldestToken = pendingReservations.keys().next().value;
      pendingReservations.delete(oldestToken);
    }

    // 拍人者冷却只与时间有关，可安全清理早已过期的记录。
    if (pokerCooldowns.size > MAX_POKER_COOLDOWNS) {
      const cutoff = now - POKER_PRUNE_AGE_MS;
      for (const [key, entry] of pokerCooldowns) {
        if (entry.at < cutoff) pokerCooldowns.delete(key);
      }
    }

    // 被拍者冷却在规模过大时优先清理超长期陈旧记录，仍超限时按最久未更新淘汰。
    if (targetCooldowns.size > MAX_TARGET_COOLDOWNS) {
      const cutoff = now - TARGET_PRUNE_AGE_MS;
      for (const [key, entry] of targetCooldowns) {
        if (entry.at < cutoff) targetCooldowns.delete(key);
      }
      while (targetCooldowns.size > MAX_TARGET_COOLDOWNS) {
        const oldestKey = targetCooldowns.keys().next().value;
        targetCooldowns.delete(oldestKey);
      }
    }

    return token;
  }

  /** 发送成功后确认本次预占，释放回滚快照。 */
  function commit(token) {
    return pendingReservations.delete(token);
  }

  /**
   * 渲染或发送失败时回滚本次预占的冷却。
   * 仅当对应冷却槽仍属于本次 token 时回退，避免覆盖后续更新的出图记录。
   */
  function rollback(token) {
    const snapshot = pendingReservations.get(token);
    if (!snapshot) return false;
    pendingReservations.delete(token);

    const { targetKey, pokerKey, prevTarget, prevPoker } = snapshot;
    if (targetCooldowns.get(targetKey)?.token === token) {
      if (prevTarget) targetCooldowns.set(targetKey, prevTarget);
      else targetCooldowns.delete(targetKey);
    }
    if (pokerCooldowns.get(pokerKey)?.token === token) {
      if (prevPoker) pokerCooldowns.set(pokerKey, prevPoker);
      else pokerCooldowns.delete(pokerKey);
    }
    return true;
  }

  /**
   * 该目标最新出图被成功撤回后，解除其被拍者冷却。
   * token 必须仍是该目标当前最新的出图；旧图的撤回不影响更新的一张。
   */
  function markRecalled({ gid, target, token }) {
    const targetKey = `${Number(gid)}:${Number(target)}`;
    const current = targetCooldowns.get(targetKey);
    if (!current || current.token !== token) return false;
    targetCooldowns.delete(targetKey);
    return true;
  }

  function reset() {
    groups.clear();
    targetCooldowns.clear();
    pokerCooldowns.clear();
    pendingReservations.clear();
    tokenSeq = 0;
  }

  return { trackMessage, messageCount, tryReserve, commit, rollback, markRecalled, reset };
}

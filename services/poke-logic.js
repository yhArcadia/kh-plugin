/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-23 16:08:53
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-23 18:56:11
 * @FilePath: /kh-plugin/services/poke-logic.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

const MAX_SEEN_MESSAGE_IDS = 500;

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

export function createPokeState() {
  /** gid -> { seq, seen:Set<string>, order:string[] } */
  const groups = new Map();
  /** `${gid}:${targetUid}` -> { at, seq, token } */
  const targetCooldowns = new Map();
  /** `${gid}:${pokerUid}` -> at */
  const pokerCooldowns = new Map();
  let tokenSeq = 0;

  function groupState(gid) {
    let state = groups.get(gid);
    if (!state) {
      state = { seq: 0, seen: new Set(), order: [] };
      groups.set(gid, state);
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

    const targetCd = targetCooldowns.get(targetKey);
    if (targetCd) {
      const timeOk = cooldownMs <= 0 || now - targetCd.at > cooldownMs;
      const messagesOk = minMessages <= 0 || seq - targetCd.seq > minMessages;
      if (!timeOk || !messagesOk) return 0;
    }

    const pokerAt = pokerCooldowns.get(pokerKey);
    if (pokerAt !== undefined && cooldownMs > 0 && now - pokerAt <= cooldownMs) return 0;

    const token = ++tokenSeq;
    targetCooldowns.set(targetKey, { at: now, seq, token });
    pokerCooldowns.set(pokerKey, now);

    // 拍人者冷却只与时间有关，可安全清理早已过期的记录；被拍者记录不按时间清理（群很安静时仍需满足消息数）。
    if (pokerCooldowns.size > 5000) {
      const cutoff = now - 24 * 3600 * 1000;
      for (const [key, at] of pokerCooldowns) {
        if (at < cutoff) pokerCooldowns.delete(key);
      }
    }
    return token;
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
    tokenSeq = 0;
  }

  return { trackMessage, messageCount, tryReserve, markRecalled, reset };
}
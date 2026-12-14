/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-09 20:31:53
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 23:06:52
 * @FilePath: /kh-plugin/services/message-stats/history-guard.js
 * @Description: 历史补录保护
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

const COOLDOWN_MS = 2 * 60 * 60 * 1000;
const FAILURE_BASE_MS = 30 * 60 * 1000;
const FAILURE_MAX_MS = 3 * 60 * 60 * 1000;
const RISK = /(风险|风控|频繁|冻结|验证|限制|请稍后|操作过于频繁|too many requests|rate.?limit|blocked|risk)/i;

let storeRef = null;
let loaded = false;
let cooldownUntil = 0;
let cooldownReason = '';
let requestsRound = 0;
let requestsToday = 0;
let day = today();
const failures = new Map();

function today() {
  return new Date().toLocaleDateString('en-CA');
}

function riskText(err) {
  return String(err?.message ?? err?.errstr ?? err);
}

export class BackfillCooldownError extends Error {
  constructor(until, reason = '') {
    super('补录冷却中，至 ' + new Date(until).toLocaleString('zh-CN') + (reason ? '（' + reason + '）' : ''));
    this.name = 'BackfillCooldownError';
    this.code = 'BACKFILL_COOLDOWN';
    this.until = until;
  }
}

export class BackfillQuarantineError extends Error {
  constructor(gid, until) {
    super('群 ' + gid + ' 补录已隔离，至 ' + new Date(until).toLocaleString('zh-CN'));
    this.name = 'BackfillQuarantineError';
    this.code = 'BACKFILL_QUARANTINE';
    this.gid = gid;
    this.until = until;
  }
}

function storeGet(name) {
  try { return storeRef?.maintenance?.(name) ?? null; } catch { return null; }
}

function storeSet(name, value) {
  try { storeRef?.setMaintenance?.(name, String(value)); } catch { }
}

function persistCooldown() {
  storeSet('backfill_cooldown_until', cooldownUntil);
  storeSet('backfill_cooldown_reason', cooldownReason);
}

function persistCounters() {
  storeSet('backfill_day', day);
  storeSet('backfill_requests_today', requestsToday);
}

function persistFailures() {
  const now = Date.now();
  const data = {};
  for (const [gid, state] of failures) if (state.until > now) data[gid] = state;
  storeSet('backfill_failures', JSON.stringify(data));
}

function rollDay() {
  const current = today();
  if (current === day) return;
  day = current;
  requestsToday = 0;
  requestsRound = 0;
  persistCounters();
}

export function initHistoryGuard(store) {
  if (storeRef === store && loaded) return;
  storeRef = store ?? null;
  loaded = true;
  try {
    const until = Number(storeGet('backfill_cooldown_until') || 0);
    if (until > Date.now()) {
      cooldownUntil = until;
      cooldownReason = String(storeGet('backfill_cooldown_reason') || '');
    } else {
      cooldownUntil = 0;
      cooldownReason = '';
    }
    const savedDay = storeGet('backfill_day');
    if (savedDay === day) requestsToday = Number(storeGet('backfill_requests_today') || 0) || 0;
    else persistCounters();
    const savedFailures = JSON.parse(storeGet('backfill_failures') || '{}');
    const now = Date.now();
    failures.clear();
    for (const [gid, state] of Object.entries(savedFailures)) {
      const until = Number(state?.until || 0);
      if (until > now) failures.set(Number(gid), { count: Number(state.count) || 1, until });
    }
  } catch { }
}

export function historyDelay() {
  // 每页之间等待约 1 分钟（60–65 秒），所有补录共用
  return 60000 + Math.floor(Math.random() * 5001);
}

export function isRiskError(err) {
  return RISK.test(riskText(err));
}

export function isCooling() {
  return Date.now() < cooldownUntil;
}

export function isBlocked(gid) {
  if (isCooling()) return '冷却中';
  const state = failures.get(Number(gid));
  return state && state.until > Date.now() ? '隔离中' : null;
}

export function ensureRequest(gid) {
  rollDay();
  const now = Date.now();
  if (now < cooldownUntil) throw new BackfillCooldownError(cooldownUntil, cooldownReason);
  const state = failures.get(Number(gid));
  if (state && state.until > now) throw new BackfillQuarantineError(Number(gid), state.until);
  requestsRound++;
  requestsToday++;
  if (requestsToday % 10 === 0) persistCounters();
}

export function startRound() {
  rollDay();
  requestsRound = 0;
}

export function trip(reason, durationMs = COOLDOWN_MS) {
  cooldownUntil = Date.now() + durationMs;
  cooldownReason = String(reason || '').slice(0, 160);
  persistCooldown();
}

export function fail(gid) {
  const key = Number(gid);
  const previous = failures.get(key);
  const count = (previous?.count || 0) + 1;
  const wait = Math.min(FAILURE_BASE_MS * 2 ** count, FAILURE_MAX_MS);
  failures.set(key, { count, until: Date.now() + wait });
  persistFailures();
}

export function success(gid) {
  if (failures.delete(Number(gid))) persistFailures();
}

export function snapshot() {
  rollDay();
  const now = Date.now();
  return {
    cooling: now < cooldownUntil,
    until: cooldownUntil,
    reason: cooldownReason,
    requestsRound,
    requestsToday,
    quarantined: [...failures.values()].filter(state => state.until > now).length
  };
}

export function __resetHistoryGuardForTests() {
  storeRef = null;
  loaded = false;
  cooldownUntil = 0;
  cooldownReason = '';
  requestsRound = 0;
  requestsToday = 0;
  day = today();
  failures.clear();
}

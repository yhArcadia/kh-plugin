/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-08 20:15:20
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-09-08 21:36:47
 * @FilePath: /kh-plugin/components/runtime.js
 * @Description: 运行时状态
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import fs from 'node:fs';
import { ensureRuntimePaths, headsDir } from './paths.js';
import { loadConfig, reloadConfig, configPaths } from './config.js';
import { scanKeys } from './storage.js';
import { createMemberUpdater } from '../services/member-updater.js';
import { log } from '../utils/logger.js';

ensureRuntimePaths();

let _config = loadConfig();
let _memberUpdater = createMemberUpdater({ redis, config: _config, headsDir });

export const config = new Proxy({}, {
  get(_, prop) { return _config[prop]; },
  set(_, prop, value) { _config[prop] = value; return true; },
  ownKeys() { return Reflect.ownKeys(_config); },
  getOwnPropertyDescriptor(_, prop) { return Reflect.getOwnPropertyDescriptor(_config, prop); },
  has(_, prop) { return prop in _config; }
});

export function getRawConfig() { return _config; }

export function refreshConfig() {
  _config = reloadConfig();
  globalThis.Bot?.emit?.('kh.messageStatsConfigChanged');
  _memberUpdater = createMemberUpdater({ redis, config: _config, headsDir });
  const state = globalThis.__whoAreYouRuntime;
  if (state?.scheduler) {
    state.scheduler.config = _config;
    state.scheduler.reschedule();
  }
  if (state?.orphanScheduler) {
    state.orphanScheduler.config = _config;
    state.orphanScheduler.reschedule();
  }
  if (state?.htmlCacheScheduler) {
    state.htmlCacheScheduler.config = _config;
    state.htmlCacheScheduler.reschedule();
  }
  return _config;
}

export const headDir = headsDir;
export const memberUpdater = new Proxy({}, {
  get(_, prop) { return _memberUpdater[prop]; },
  set(_, prop, value) { _memberUpdater[prop] = value; return true; }
});
export const scanLegacyKeys = pattern => scanKeys(redis, pattern, { count: 500, maxKeys: 100000 });

const state = globalThis.__whoAreYouRuntime ||= { monitorCdMap: new Map(), bot: null, scheduler: null };

if (!state._configWatcherSetup) {
  state._configWatcherSetup = true;
  fs.watchFile(configPaths.userConfigPath, { interval: 2000 }, (curr, prev) => {
    if (curr.mtimeMs !== prev.mtimeMs) {
      try {
        refreshConfig();
        log.m('检测到 config.yaml 变更，配置已重载。');
      } catch (err) {
        log.w(`配置重载失败: ${err.message}`);
      }
    }
  });
}

export function checkAndSetMonitorCD(gid, uid) {
  const now = Date.now();
  const key = `${gid}:${uid}`;
  const expireAt = state.monitorCdMap.get(key);
  if (expireAt && expireAt > now) return true;
  state.monitorCdMap.set(key, now + Number(config.monitorCD || 600) * 1000);
  if (state.monitorCdMap.size > 50000) {
    for (const [candidate, expires] of state.monitorCdMap) if (expires <= now) state.monitorCdMap.delete(candidate);
  }
  return false;
}

export function getBot() {
  return state.bot || globalThis.Bot;
}

export function setBot(bot) {
  state.bot = bot || globalThis.Bot || null;
  return state.bot;
}

export async function isOperationRunning(key) {
  if (key) return Boolean(await redis.exists(key));
  return Boolean(await redis.exists(`${_config.redisPrefix}${_config.lockKeyOperation}`));
}

export async function clearStaleOperationLock() {
  const lockKey = `${_config.redisPrefix}${_config.lockKeyOperation}`;
  const existed = await redis.exists(lockKey);
  if (existed) {
    await redis.del(lockKey);
    log.i(`已清除残留的操作锁 ${lockKey}，可正常发起新的更新任务。`);
  }
}

export function schedulerState() {
  return state;
}
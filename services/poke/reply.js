/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-23 16:08:53
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-23 19:30:00
 * @FilePath: /kh-plugin/services/poke/reply.js
 * @Description: 群拍一拍旁听与轻量身份记录出图
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { config as runtimeConfig } from '../../components/runtime.js';
import { getHistoryDetailed as defaultGetHistoryDetailed } from '../../components/storage.js';
import { isGroupAllowed as defaultIsGroupAllowed } from '../../utils/group-policy.js';
import { getGroupName as defaultGetGroupName } from '../../utils/group-name.js';
import {
  extractMessageIds,
  recallTrackedMessage as defaultRecallTrackedMessage,
  recordReplyResult as defaultRecordReplyResult
} from '../../utils/kh-message-tracker.js';
import { log } from '../../utils/logger.js';
import {
  createPokeState,
  isPokeGroupEligible,
  isPokeTargetAllowed,
  selectPokeHistory
} from './logic.js';

const LISTENER_KEY = Symbol.for('kh-plugin.poke.listener');
const pokeState = createPokeState();

let cachedRenderHistory = null;
async function loadRenderHistory() {
  if (!cachedRenderHistory) {
    cachedRenderHistory = (await import('../history-renderer.js')).renderHistory;
  }
  return cachedRenderHistory;
}

function collectBotUids(event) {
  const uids = new Set();
  const add = value => {
    const n = Number(value);
    if (Number.isSafeInteger(n) && n > 0) uids.add(n);
  };
  add(event?.self_id);
  const uin = globalThis.Bot?.uin;
  if (Array.isArray(uin)) for (const value of uin) add(value);
  else add(uin);
  return uids;
}

function recallDelaySeconds(cfg) {
  const seconds = Number(cfg.pokeRecallSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(120, Math.floor(seconds));
}

function scheduleRecall(target, messageId, seconds, onRecalled, recallFn = defaultRecallTrackedMessage) {
  const timer = setTimeout(async () => {
    try {
      const recalled = await recallFn(target, messageId);
      if (!recalled) {
        log.w(`拍一拍记录图自动撤回失败（message_id=${messageId}），被拍者冷却保持不变`);
        return;
      }
      try {
        onRecalled?.();
      } catch (err) {
        log.w(`拍一拍撤回后解除冷却失败（message_id=${messageId}）：${err?.message || err}`);
      }
    } catch (err) {
      log.w(`拍一拍记录图自动撤回失败（message_id=${messageId}）：${err?.message || err}`);
    }
  }, seconds * 1000);
  timer.unref?.();
}

/**
 * 处理一次群拍一拍事件。返回 true 表示本次实际进入了渲染/发送流程并成功发送。
 * 允许自己拍自己（poker === target）；跳过机器人自身与用户黑名单中的被拍者。
 */
export async function handlePokeEvent(event, deps = {}) {
  const cfg = deps.config ?? runtimeConfig;
  const state = deps.state ?? pokeState;
  const redisClient = deps.redis ?? globalThis.redis;
  const getHistoryDetailed = deps.getHistoryDetailed ?? defaultGetHistoryDetailed;
  const isGroupAllowed = deps.isGroupAllowed ?? defaultIsGroupAllowed;
  const getGroupName = deps.getGroupName ?? defaultGetGroupName;
  const renderHistory = deps.renderHistory ?? null;
  const recordReplyResult = deps.recordReplyResult ?? defaultRecordReplyResult;
  const recallFn = deps.recallTrackedMessage ?? defaultRecallTrackedMessage;
  const nowFn = deps.now ?? Date.now;

  if (!event || event.post_type !== 'notice' || event.sub_type !== 'poke') return false;
  if (!event.group_id || !event.user_id || !event.target_id) return false;
  if (!cfg.pokeEnabled) return false;

  const gid = Number(event.group_id);
  const poker = Number(event.user_id);
  const target = Number(event.target_id);
  if (![gid, poker, target].every(value => Number.isSafeInteger(value) && value > 0)) return false;
  if (!isPokeGroupEligible(gid, cfg, isGroupAllowed)) return false;
  if (!isPokeTargetAllowed(target, cfg)) return false;

  const botUids = collectBotUids(event);
  if (botUids.has(poker) || botUids.has(target)) return false;

  let detail;
  try {
    detail = await getHistoryDetailed(redisClient, cfg, gid, target);
  } catch (err) {
    log.w(`拍一拍读取目标历史失败（群 ${gid} 用户 ${target}）：${err?.message || err}`);
    return false;
  }
  if (!detail || detail.corrupt) {
    if (detail?.corrupt) log.w(`拍一拍跳过损坏历史：群 ${gid} 用户 ${target}`);
    return false;
  }
  if (detail.history.length === 0) return false;

  const selection = selectPokeHistory(detail.history, cfg.pokeEarliestCount, cfg.pokeLatestCount);
  if (selection.items.length === 0) return false;

  // 读取历史期间配置可能被修改，出图前再确认一次。
  if (!isPokeGroupEligible(gid, cfg, isGroupAllowed)) return false;
  if (!isPokeTargetAllowed(target, cfg)) return false;

  const reservationToken = state.tryReserve({
    gid,
    poker,
    target,
    now: nowFn(),
    cooldownSeconds: cfg.pokeCooldownSeconds,
    cooldownMessages: cfg.pokeCooldownMessages
  });
  if (!reservationToken) return false;

  let img;
  try {
    const render = renderHistory || await loadRenderHistory();
    // 复用原有身份历史卡片（chat.html），只挑出最早/最近若干条并跳过系统消息。
    img = await render({
      e: event,
      groupId: gid,
      gname: getGroupName(gid, event.bot),
      member: { user_id: target },
      inquirer: {},
      fullHistory: detail.history,
      renderLimit: 0,
      showTimeline: true,
      redis: redisClient,
      config: cfg,
      commonGroupCount: 1,
      renderScale: cfg.pokeRenderScale,
      historyIndices: selection.items.map(item => item.index),
      includeSystemMessages: false,
      saveId: `poke_${gid}_${target}`
    });
  } catch (err) {
    state.rollback(reservationToken);
    log.w(`拍一拍记录图渲染失败（群 ${gid} 用户 ${target}）：${err?.message || err}`);
    return false;
  }
  if (!img) {
    state.rollback(reservationToken);
    return false;
  }

  let result;
  try {
    if (typeof event.reply === 'function') result = await event.reply(img);
    else if (typeof event.group?.sendMsg === 'function') result = await event.group.sendMsg(img);
    else throw new Error('没有可用的发送接口');
  } catch (err) {
    state.rollback(reservationToken);
    log.w(`拍一拍记录图发送失败（群 ${gid} 用户 ${target}）：${err?.message || err}`);
    return false;
  }

  state.commit(reservationToken);

  // 接入 kh 消息追踪，使群友也能通过贴表情/引用撤回拍一拍记录图。
  const ids = extractMessageIds(result);
  if (ids.length === 0 && (typeof result === 'number' || typeof result === 'string') && /^-?\d+$/.test(String(result))) {
    ids.push(String(result));
  }
  recordReplyResult(event, ids.length > 0 ? { message_id: ids } : result, cfg);

  const seconds = recallDelaySeconds(cfg);
  if (seconds > 0) {
    if (ids.length > 0) {
      scheduleRecall(event, ids[0], seconds, () => {
        // 只有还是该目标最新的那张图成功撤回，才解除被拍者冷却；拍人者冷却不动。
        if (state.markRecalled({ gid, target, token: reservationToken })) {
          log.d(`拍一拍记录图已成功撤回，解除被拍者冷却：群 ${gid} 用户 ${target}`);
        }
      }, recallFn);
    } else {
      log.w(`拍一拍记录图已发送，但未能获取 message_id，无法自动撤回（群 ${gid} 用户 ${target}）`);
    }
  }
  return true;
}

/**
 * 在 kh 插件加载时注册旁听监听。重复调用（Yunzai 会实例化两次插件类）只注册一次。
 */
export function registerPokeListener(bot) {
  if (!bot || typeof bot.on !== 'function') {
    log.w('拍一拍监听注册失败：Bot.on 不可用');
    return false;
  }
  if (globalThis[LISTENER_KEY]) return true;

  const onPoke = event => {
    handlePokeEvent(event).catch(err => log.w(`拍一拍处理异常：${err?.message || err}`));
  };
  const onMessage = event => {
    try {
      if (!runtimeConfig.pokeEnabled) return;
      const gid = Number(event?.group_id);
      if (!isPokeGroupEligible(gid, runtimeConfig, defaultIsGroupAllowed)) return;
      if (event?.user_id && collectBotUids(event).has(Number(event.user_id))) return;
      pokeState.trackMessage(gid, event?.message_id ?? event?.message_seq ?? null);
    } catch (err) {
      log.w(`拍一拍群消息计数异常：${err?.message || err}`);
    }
  };

  bot.on('notice.group.poke', onPoke);
  bot.on('message.group', onMessage);
  globalThis[LISTENER_KEY] = true;
  log.i('已注册拍一拍监听');
  return true;
}

export function __resetPokeStateForTests() {
  pokeState.reset();
}

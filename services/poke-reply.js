/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-23 16:08:53
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-23 18:56:30
 * @FilePath: /kh-plugin/services/poke-reply.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { config } from '../components/runtime.js';
import { getHistoryDetailed } from '../components/storage.js';
import { isGroupAllowed } from '../utils/group-policy.js';
import { getGroupName } from '../utils/group-name.js';
import { extractMessageIds, recallTrackedMessage } from '../utils/kh-message-tracker.js';
import { log } from '../utils/logger.js';
import { createPokeState, isPokeGroupEligible, selectPokeHistory } from './poke-logic.js';
import { renderHistory } from './history-renderer.js';

const LISTENER_KEY = Symbol.for('kh-plugin.poke.listener');
const pokeState = createPokeState();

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

function recallDelaySeconds() {
  const seconds = Number(config.pokeRecallSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.min(120, Math.floor(seconds));
}

function scheduleRecall(target, messageId, seconds, onRecalled) {
  const timer = setTimeout(async () => {
    try {
      const recalled = await recallTrackedMessage(target, messageId);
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
 * 处理一次群拍一拍事件。返回 true 表示本次实际进入了渲染/发送流程。
 */
export async function handlePokeEvent(event) {
  if (!event || event.post_type !== 'notice' || event.sub_type !== 'poke') return false;
  if (!event.group_id || !event.user_id || !event.target_id) return false;
  if (!config.pokeEnabled) return false;

  const gid = Number(event.group_id);
  const poker = Number(event.user_id);
  const target = Number(event.target_id);
  if (![gid, poker, target].every(value => Number.isSafeInteger(value) && value > 0)) return false;
  if (!isPokeGroupEligible(gid, config, isGroupAllowed)) return false;

  const botUids = collectBotUids(event);
  if (botUids.has(poker) || botUids.has(target)) return false;

  let detail;
  try {
    detail = await getHistoryDetailed(globalThis.redis, config, gid, target);
  } catch (err) {
    log.w(`拍一拍读取目标历史失败（群 ${gid} 用户 ${target}）：${err?.message || err}`);
    return false;
  }
  if (!detail || detail.corrupt) {
    if (detail?.corrupt) log.w(`拍一拍跳过损坏历史：群 ${gid} 用户 ${target}`);
    return false;
  }
  if (detail.history.length === 0) return false;

  const selection = selectPokeHistory(detail.history, config.pokeEarliestCount, config.pokeLatestCount);
  if (selection.items.length === 0) return false;

  // 读取历史期间配置可能被修改，出图前再确认一次。
  if (!isPokeGroupEligible(gid, config, isGroupAllowed)) return false;

  const reservationToken = pokeState.tryReserve({
    gid,
    poker,
    target,
    now: Date.now(),
    cooldownSeconds: config.pokeCooldownSeconds,
    cooldownMessages: config.pokeCooldownMessages
  });
  if (!reservationToken) return false;

  let img;
  try {
    // 复用原有身份历史卡片（chat.html），只挑出最早/最近若干条并跳过系统消息。
    img = await renderHistory({
      e: event,
      groupId: gid,
      gname: getGroupName(gid, event.bot),
      member: { user_id: target },
      inquirer: {},
      fullHistory: detail.history,
      renderLimit: 0,
      showTimeline: true,
      redis: globalThis.redis,
      config,
      commonGroupCount: 1,
      renderScale: config.pokeRenderScale,
      historyIndices: selection.items.map(item => item.index),
      includeSystemMessages: false,
      saveId: `poke_${gid}_${target}`
    });
  } catch (err) {
    log.w(`拍一拍记录图渲染失败（群 ${gid} 用户 ${target}）：${err?.message || err}`);
    return false;
  }
  if (!img) return false;

  let result;
  try {
    if (typeof event.reply === 'function') result = await event.reply(img);
    else if (typeof event.group?.sendMsg === 'function') result = await event.group.sendMsg(img);
    else throw new Error('没有可用的发送接口');
  } catch (err) {
    log.w(`拍一拍记录图发送失败（群 ${gid} 用户 ${target}）：${err?.message || err}`);
    return false;
  }

  const seconds = recallDelaySeconds();
  if (seconds > 0) {
    const ids = extractMessageIds(result);
    if (ids.length === 0 && (typeof result === 'number' || typeof result === 'string') && /^-?\d+$/.test(String(result))) {
      ids.push(String(result));
    }
    if (ids.length > 0) {
      scheduleRecall(event, ids[0], seconds, () => {
        // 只有还是该目标最新的那张图成功撤回，才解除被拍者冷却；拍人者冷却不动。
        if (pokeState.markRecalled({ gid, target, token: reservationToken })) {
          log.d(`拍一拍记录图已成功撤回，解除被拍者冷却：群 ${gid} 用户 ${target}`);
        }
      });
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
      if (!config.pokeEnabled) return;
      const gid = Number(event?.group_id);
      if (!isPokeGroupEligible(gid, config, isGroupAllowed)) return;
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
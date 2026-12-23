/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-23 16:08:53
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-23 22:28:45
 * @FilePath: /kh-plugin/tests/poke.test.js
 * @Description: 拍一拍筛选、冷却、回滚与事件处理单元测试
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPokeState,
  isPokeGroupEligible,
  isPokeTargetAllowed,
  selectPokeHistory
} from '../services/poke/logic.js';
import { defaultConfig } from '../components/config.js';
import { recallTrackedMessage } from '../utils/kh-message-tracker.js';

globalThis.redis ??= {};
globalThis.logger ??= { info() {}, warn() {}, error() {}, debug() {}, mark() {} };
const { handlePokeEvent } = await import('../services/poke/reply.js');

const cd = { cooldownSeconds: 30, cooldownMessages: 10 };
const t0 = 1_000_000;

test('拍一拍默认配置', () => {
  assert.equal(defaultConfig.pokeEnabled, false);
  assert.deepEqual(defaultConfig.pokeGroups, []);
  assert.equal(defaultConfig.pokeEarliestCount, 2);
  assert.equal(defaultConfig.pokeLatestCount, 3);
  assert.equal(defaultConfig.pokeRenderScale, 100);
  assert.equal(defaultConfig.pokeRecallSeconds, 60);
  assert.equal(defaultConfig.pokeCooldownSeconds, 30);
  assert.equal(defaultConfig.pokeCooldownMessages, 10);
});

test('选记录：最早与最近之间省略中间记录', () => {
  const history = Array.from({ length: 10 }, (_, i) => ({ n: i }));
  const selected = selectPokeHistory(history, 2, 3);
  assert.deepEqual(selected.items.map(item => item.index), [0, 1, 7, 8, 9]);
  assert.equal(selected.omitted, 5);
  assert.equal(selected.earliestCount, 2);
  assert.equal(selected.latestCount, 3);
  assert.equal(selected.items[0].record.n, 0);
  assert.equal(selected.items[4].record.n, 9);
});

test('选记录：记录不足时不重复展示', () => {
  const history = Array.from({ length: 4 }, (_, i) => ({ n: i }));
  const selected = selectPokeHistory(history, 2, 3);
  assert.deepEqual(selected.items.map(item => item.index), [0, 1, 2, 3]);
  assert.equal(selected.omitted, 0);
});

test('选记录：条数为 0 时返回空', () => {
  const history = [{ n: 0 }];
  assert.equal(selectPokeHistory(history, 0, 0).items.length, 0);
  assert.equal(selectPokeHistory(history, 2, 0).items.length, 1);
  assert.equal(selectPokeHistory([], 2, 3).items.length, 0);
});

test('群资格：总开关、群列表、潜水群与既有群策略', () => {
  const cfg = patch => ({ ...defaultConfig, pokeEnabled: true, ...patch });
  const allow = () => true;
  assert.equal(isPokeGroupEligible(100, defaultConfig, allow), false);
  assert.equal(isPokeGroupEligible(100, cfg(), allow), true);
  assert.equal(isPokeGroupEligible(100, cfg({ pokeEnabled: false }), allow), false);
  assert.equal(isPokeGroupEligible(100, cfg({ pokeGroups: [200] }), allow), false);
  assert.equal(isPokeGroupEligible(200, cfg({ pokeGroups: [200] }), allow), true);
  assert.equal(isPokeGroupEligible(100, cfg({ divingGroups: [100] }), allow), false);
  assert.equal(isPokeGroupEligible(100, cfg(), () => false), false);
});

test('目标资格：跳过用户黑名单', () => {
  const cfg = { ...defaultConfig, userBlacklist: [222] };
  assert.equal(isPokeTargetAllowed(111, cfg), true);
  assert.equal(isPokeTargetAllowed(222, cfg), false);
  assert.equal(isPokeTargetAllowed('222', cfg), false);
  assert.equal(isPokeTargetAllowed(0, cfg), false);
});

test('群消息计数按 message_id 去重并分群隔离', () => {
  const state = createPokeState();
  assert.equal(state.trackMessage(1, 100), true);
  assert.equal(state.trackMessage(1, 100), false);
  assert.equal(state.trackMessage(1, 101), true);
  assert.equal(state.messageCount(1), 2);
  assert.equal(state.trackMessage(2, 100), true);
  assert.equal(state.messageCount(2), 1);
  assert.equal(state.trackMessage(1, 102), true);
  assert.equal(state.messageCount(1), 3);
});

test('被拍者冷却：超过 30 秒且超过 10 条消息两个条件同时满足才放行', () => {
  const state = createPokeState();
  assert.ok(state.tryReserve({ gid: 1, poker: 11, target: 22, now: t0, ...cd }) > 0);

  for (let i = 0; i < 10; i++) state.trackMessage(1, i + 1);
  // 时间已过，但消息刚好 10 条（未超过）→ 拒绝
  assert.equal(state.tryReserve({ gid: 1, poker: 33, target: 22, now: t0 + 31_000, ...cd }), 0);

  state.trackMessage(1, 11);
  // 消息已超过 10 条，但时间刚好 30 秒（未超过）→ 拒绝
  assert.equal(state.tryReserve({ gid: 1, poker: 33, target: 22, now: t0 + 30_000, ...cd }), 0);

  // 两个条件都满足 → 放行（任意其他人拍被拍者也要重新过被拍者冷却）
  assert.ok(state.tryReserve({ gid: 1, poker: 33, target: 22, now: t0 + 30_001, ...cd }) > 0);
  // 冷却重新开始：同一时间再拍被拒
  assert.equal(state.tryReserve({ gid: 1, poker: 44, target: 22, now: t0 + 30_002, ...cd }), 0);
});

test('拍人者冷却：只卡时间，不要求消息数', () => {
  const state = createPokeState();
  assert.ok(state.tryReserve({ gid: 1, poker: 11, target: 22, now: t0, ...cd }) > 0);
  state.trackMessage(1, 1);
  // 到别的目标不受被拍者冷却影响，但拍人者仍冷却
  assert.equal(state.tryReserve({ gid: 1, poker: 11, target: 33, now: t0 + 30_000, ...cd }), 0);
  // 刚过 30 秒即可再拍，不要求 10 条消息
  assert.ok(state.tryReserve({ gid: 1, poker: 11, target: 33, now: t0 + 30_001, ...cd }) > 0);
});

test('被冷却拦下的尝试不会给拍人者写入冷却', () => {
  const state = createPokeState();
  assert.ok(state.tryReserve({ gid: 1, poker: 11, target: 22, now: t0, ...cd }) > 0);
  assert.equal(state.tryReserve({ gid: 1, poker: 33, target: 22, now: t0 + 5_000, ...cd }), 0);
  // 33 被 22 的被拍者冷却拦下，不应因此被锁 30 秒；马上拍别人应放行
  assert.ok(state.tryReserve({ gid: 1, poker: 33, target: 44, now: t0 + 6_000, ...cd }) > 0);
});

test('预占回滚：渲染/发送失败时释放冷却，且已提交后不可回滚', () => {
  const state = createPokeState();
  const token = state.tryReserve({ gid: 1, poker: 11, target: 22, now: t0, ...cd });
  assert.ok(token > 0);
  assert.equal(state.rollback(token), true);
  // 回滚后同一拍人者与同一被拍者立即恢复可触发
  const second = state.tryReserve({ gid: 1, poker: 11, target: 22, now: t0 + 1_000, ...cd });
  assert.ok(second > 0);
  assert.equal(state.commit(second), true);
  // 已 commit 的 token 不能再回滚
  assert.equal(state.rollback(second), false);
  assert.equal(state.tryReserve({ gid: 1, poker: 11, target: 22, now: t0 + 2_000, ...cd }), 0);
});

test('自动撤回成功：解除被拍者冷却，拍人者 30 秒冷却保留', () => {
  const state = createPokeState();
  const token = state.tryReserve({ gid: 1, poker: 11, target: 22, now: t0, ...cd });
  assert.ok(token > 0);

  // 还没撤回、没有新消息：原规则下拒绝
  assert.equal(state.tryReserve({ gid: 1, poker: 33, target: 22, now: t0 + 31_000, ...cd }), 0);

  assert.equal(state.markRecalled({ gid: 1, target: 22, token }), true);
  // 拍人者 11 的冷却不因撤回而解除
  assert.equal(state.tryReserve({ gid: 1, poker: 11, target: 44, now: t0 + 10_000, ...cd }), 0);
  // 撤回后任何人拍 22 不再需要 >10 条消息
  assert.ok(state.tryReserve({ gid: 1, poker: 33, target: 22, now: t0 + 31_000, ...cd }) > 0);
});

test('旧图的撤回不会解除更新一张图的冷却', () => {
  const state = createPokeState();
  const first = state.tryReserve({ gid: 1, poker: 11, target: 22, now: t0, ...cd });
  for (let i = 1; i <= 11; i++) state.trackMessage(1, i);
  const second = state.tryReserve({ gid: 1, poker: 33, target: 22, now: t0 + 31_000, ...cd });
  assert.ok(first > 0 && second > 0 && second !== first);

  assert.equal(state.markRecalled({ gid: 1, target: 22, token: first }), false);
  // 第二张还在，仍受其冷却保护
  assert.equal(state.tryReserve({ gid: 1, poker: 44, target: 22, now: t0 + 31_001, ...cd }), 0);

  assert.equal(state.markRecalled({ gid: 1, target: 22, token: second }), true);
  assert.ok(state.tryReserve({ gid: 1, poker: 44, target: 22, now: t0 + 62_000, ...cd }) > 0);
});

test('对不存在的出图调用 markRecalled 无效果', () => {
  const state = createPokeState();
  assert.equal(state.markRecalled({ gid: 1, target: 22, token: 1 }), false);
});

test('撤回成功判定：成功才解除被拍者冷却', async () => {
  assert.equal(await recallTrackedMessage({ group: { recallMsg: async () => [{ status: 'ok' }] } }, '1'), true);
  assert.equal(await recallTrackedMessage({ group: { recallMsg: async () => [{ status: 'failed' }] } }, '1'), false);
  assert.equal(await recallTrackedMessage({ group: { recallMsg: async () => [new Error('failed')] } }, '1'), false);
  assert.equal(await recallTrackedMessage({ bot: { sendApi: async () => ({ status: 'ok' }) } }, '1'), true);
});

function makePokeEvent(patch = {}) {
  return {
    post_type: 'notice',
    sub_type: 'poke',
    group_id: 10001,
    self_id: 99999,
    user_id: 11111,
    target_id: 22222,
    reply: async () => ({ message_id: 555 }),
    ...patch
  };
}

function makeDeps(patch = {}) {
  const recorded = [];
  const state = createPokeState();
  return {
    recorded,
    state,
    deps: {
      config: { ...defaultConfig, pokeEnabled: true, pokeRecallSeconds: 0 },
      state,
      isGroupAllowed: () => true,
      getGroupName: () => '测试群',
      getHistoryDetailed: async () => ({ corrupt: false, history: [{ recordTime: '2026-01-01 00:00:00' }] }),
      renderHistory: async () => 'IMG',
      recordReplyResult: (_e, res) => recorded.push(res),
      now: () => t0,
      ...patch
    }
  };
}

test('handlePokeEvent：允许自拍、跳过黑名单被拍者、成功发送后记录消息用于手动撤回', async () => {
  const { deps, recorded } = makeDeps({
    config: { ...defaultConfig, pokeEnabled: true, pokeRecallSeconds: 0, userBlacklist: [33333] }
  });

  // 被拍者在黑名单中 → 跳过
  assert.equal(await handlePokeEvent(makePokeEvent({ target_id: 33333 }), deps), false);
  assert.equal(recorded.length, 0);

  // 允许自己拍自己
  assert.equal(await handlePokeEvent(makePokeEvent({ user_id: 11111, target_id: 11111 }), deps), true);
  assert.equal(recorded.length, 1);
  assert.deepEqual(recorded[0], { message_id: ['555'] });
});

test('handlePokeEvent：渲染或发送失败时回滚冷却，下次可立即重试', async () => {
  let shouldFailRender = true;
  const { deps } = makeDeps({
    renderHistory: async () => {
      if (shouldFailRender) throw new Error('render boom');
      return 'IMG';
    }
  });

  // 第一次渲染失败 → 返回 false 且冷却已回滚
  assert.equal(await handlePokeEvent(makePokeEvent(), deps), false);

  // 恢复后同一时刻立刻重试 → 应成功放行
  shouldFailRender = false;
  assert.equal(await handlePokeEvent(makePokeEvent(), deps), true);
});

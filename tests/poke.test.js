/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-23 16:08:53
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-23 18:56:36
 * @FilePath: /kh-plugin/tests/poke.test.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createPokeState, isPokeGroupEligible, selectPokeHistory } from '../services/poke-logic.js';
import { defaultConfig } from '../components/config.js';
import { recallTrackedMessage } from '../utils/kh-message-tracker.js';

const cd = { cooldownSeconds: 30, cooldownMessages: 10 };
const t0 = 1_000_000;

test('拍一拍默认配置', () => {
  assert.equal(defaultConfig.pokeEnabled, true);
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
  const cfg = patch => ({ ...defaultConfig, ...patch });
  const allow = () => true;
  assert.equal(isPokeGroupEligible(100, cfg(), allow), true);
  assert.equal(isPokeGroupEligible(100, cfg({ pokeEnabled: false }), allow), false);
  assert.equal(isPokeGroupEligible(100, cfg({ pokeGroups: [200] }), allow), false);
  assert.equal(isPokeGroupEligible(200, cfg({ pokeGroups: [200] }), allow), true);
  assert.equal(isPokeGroupEligible(100, cfg({ divingGroups: [100] }), allow), false);
  assert.equal(isPokeGroupEligible(100, cfg(), () => false), false);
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

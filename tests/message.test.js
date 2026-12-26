/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-26 18:33:38
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-26 18:37:22
 * @FilePath: /kh-plugin/tests/message.test.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.logger ??= { info() {}, warn() {}, error() {}, debug() {}, mark() {} };
const { setMsgEmojiLike } = await import('../utils/message.js');

test('setMsgEmojiLike 优先调用 e.group.setReaction 并优先传 e.seq', async () => {
  const calls = [];
  const e = {
    seq: 9527,
    message_id: 'base64-msg-id',
    group: {
      async setReaction(seq, id) {
        calls.push([seq, id]);
        return true;
      }
    },
    bot: {
      async sendApi() {
        throw new Error('不应回退到 sendApi');
      }
    }
  };

  assert.equal(await setMsgEmojiLike(e, 144), true);
  assert.deepEqual(calls, [[9527, 144]]);
});

test('setMsgEmojiLike 在 e.group 缺失时回退到 e.bot.pickGroup(group_id).setReaction', async () => {
  const calls = [];
  const e = {
    group_id: 123456,
    message_id: 8888,
    bot: {
      pickGroup(gid) {
        return {
          async setReaction(seq, id) {
            calls.push([gid, seq, id]);
            return { status: 'ok', retcode: 0 };
          }
        };
      }
    }
  };

  assert.equal(await setMsgEmojiLike(e, 124), true);
  assert.deepEqual(calls, [[123456, 8888, 124]]);
});

test('setMsgEmojiLike 当 setReaction 返回 false 或非 0 retcode 时返回 false', async () => {
  const eFalse = {
    seq: 1,
    group: { async setReaction() { return false; } }
  };
  const eErrCode = {
    seq: 2,
    group: { async setReaction() { return { retcode: 100 }; } }
  };

  assert.equal(await setMsgEmojiLike(eFalse, 174), false);
  assert.equal(await setMsgEmojiLike(eErrCode, 174), false);
});

test('setMsgEmojiLike 兼容 Milky send_group_message_reaction', async () => {
  const calls = [];
  const e = {
    group_id: '654321',
    message_seq: 42,
    message_id: '42',
    bot: {
      async send_group_message_reaction(gid, seq, reaction, isAdd) {
        calls.push([gid, seq, reaction, isAdd]);
        return { retcode: 0 };
      },
      async sendApi() {
        throw new Error('Milky 不应调用 OneBot sendApi');
      }
    }
  };

  assert.equal(await setMsgEmojiLike(e, 282), true);
  assert.deepEqual(calls, [['654321', 42, '282', true]]);

  // Milky 返回非 0 retcode
  e.bot.send_group_message_reaction = async () => ({ retcode: 500 });
  assert.equal(await setMsgEmojiLike(e, 282), false);

  // Milky 私聊（无 group_id）应直接返回 false，不穿透到 sendApi
  const privateEvent = {
    message_seq: 43,
    message_id: '43',
    bot: {
      async send_group_message_reaction() {
        throw new Error('私聊不应调用群回应接口');
      },
      async sendApi() {
        throw new Error('Milky 私聊不应穿透到 OneBot sendApi');
      }
    }
  };
  assert.equal(await setMsgEmojiLike(privateEvent, 282), false);
});

test('setMsgEmojiLike 降级兼容旧版 OneBotv11 sendApi', async () => {
  const calls = [];
  const e = {
    message_id: 777,
    bot: {
      async sendApi(action, params) {
        calls.push([action, params]);
        return { retcode: 0 };
      }
    }
  };

  assert.equal(await setMsgEmojiLike(e, 123), true);
  assert.deepEqual(calls, [['set_msg_emoji_like', { message_id: 777, emoji_id: 123, set: true }]]);

  e.bot.sendApi = async () => { throw new Error('network error'); };
  assert.equal(await setMsgEmojiLike(e, 123), false);
});

test('setMsgEmojiLike 缺少参数或无支持接口时安全返回 false', async () => {
  assert.equal(await setMsgEmojiLike(null, 144), false);
  assert.equal(await setMsgEmojiLike({ message_id: 1 }, null), false);
  assert.equal(await setMsgEmojiLike({ message_id: 1, bot: {} }, 144), false);
});

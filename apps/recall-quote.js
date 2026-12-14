/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-14 19:47:50
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 21:24:53
 * @FilePath: /kh-plugin/apps/recall-quote.js
 * @Description: 回复「撤回」以撤回机器人的消息（仅限 kh 自己发出的消息）
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { config } from '../components/runtime.js';
import {
  botCanRecallOthers,
  isTrackedKhMessage,
  pokeUser,
  recallTrackedMessage
} from '../utils/kh-message-tracker.js';
import { log } from '../utils/logger.js';

const TRIGGER = /^#?撤回$/;

function quotedMessageId(e) {
  const segments = Array.isArray(e?.message) ? e.message : [];
  const reply = segments.find(item => item?.type === 'reply');
  if (reply?.id) return reply.id;
  if (e?.source?.message_id) return e.source.message_id;
  if (e?.source?.id) return e.source.id;
  const raw = String(e?.raw_message ?? '');
  const match = raw.match(/\[CQ:reply,id=(\d+)\]/);
  return match?.[1] || null;
}

export class KhQuoteRecall extends plugin {
  constructor() {
    super({
      name: 'kh插件-引用撤回',
      dsc: '引用 kh 消息并回复撤回',
      event: 'message.group',
      priority: 100,
    });
  }

  async accept(e) {
    try {
      if (!e?.group_id || String(e.user_id) === String(e.self_id)) return;
      if (!TRIGGER.test(String(e.msg ?? '').trim())) return;
      const quotedId = quotedMessageId(e);
      if (!quotedId) return;
      if (!(await isTrackedKhMessage(config, e.group_id, quotedId))) return;
      const recalled = await recallTrackedMessage(e, quotedId);
      if (!recalled) { await pokeUser(e, e.user_id); return; }
      if (await botCanRecallOthers(e)) {
        const removed = await recallTrackedMessage(e, e.message_id);
        if (!removed) await pokeUser(e, e.user_id);
      }
    } catch (err) {
      log.w('kh 引用撤回失败', err);
    }
  }
}

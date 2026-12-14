/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-14 19:47:50
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 21:24:25
 * @FilePath: /kh-plugin/apps/recall-emoji.js
 * @Description: 贴表情回应撤回对应的 kh 插件消息（仅限 kh 自己发出的消息）。
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */
import { config } from '../components/runtime.js';
import { isTrackedKhMessage, pokeUser, recallTrackedMessage } from '../utils/kh-message-tracker.js';
import { log } from '../utils/logger.js';

const TARGET_EMOJI_ID = 123;

export class KhEmojiRecall extends plugin {
  constructor() {
    super({
      name: 'kh插件-表情撤回',
      dsc: '对 kh 消息贴指定表情后由机器人撤回',
      event: 'notice.group.msg_emoji_like',
      priority: 100,
    });
  }

  async accept(e) {
    try {
      if (!e?.group_id || !e?.message_id) return;
      const likes = Array.isArray(e.likes) ? e.likes : [];
      const hit = likes.some(item => Number(item?.emoji_id) === TARGET_EMOJI_ID &&
        Number(item?.count ?? 1) > 0);
      if (!hit) return;
      if (!(await isTrackedKhMessage(config, e.group_id, e.message_id))) return;
      const recalled = await recallTrackedMessage(e, e.message_id);
      if (!recalled) await pokeUser(e, e.user_id);
    } catch (err) {
      log.w('kh 表情撤回失败', err);
    }
  }
}

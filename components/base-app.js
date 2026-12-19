/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-08 20:15:20
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-19 21:37:12
 * @FilePath: /kh-plugin/components/base-app.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { config, getBot } from './runtime.js';
import { log } from '../utils/logger.js';
import { beginReplyTracking } from '../utils/kh-message-tracker.js';

export class BaseApp extends plugin {
  constructor({ name, dsc, rule, priority = 5000 }) {
    super({
      name,
      dsc,
      event: 'message.group',
      priority,
      rule
    });
    this.config = config;
    this.Bot = getBot();
    this.wrapReplyTracking();
    if (!this.Bot) {
      log.i(`[${name}] 构造时未获取到全局 Bot，将在5秒后重试...`);
      setTimeout(() => {
        this.Bot = getBot();
        if (this.Bot)
          log.i(`[${name}] 已延迟获取到 Bot 实例。`);
        else
          log.i(`[${name}] 延迟获取 Bot 失败。`);
      }, 5000);
    }
  }

  // 给每个命令入口包一层：命令执行期间临时记录 e.reply 返回的 message_id，供撤回功能识别 kh 消息
  wrapReplyTracking() {
    const rules = Array.isArray(this.rule) ? this.rule : [];
    const wrapped = new Set();
    for (const item of rules) {
      const fnc = item?.fnc;
      if (!fnc || wrapped.has(fnc)) continue;
      const original = this[fnc];
      if (typeof original !== 'function') continue;
      wrapped.add(fnc);
      this[fnc] = async (e, ...args) => {
        const stop = beginReplyTracking(e, this.config);
        try { return await original.apply(this, [e, ...args]); }
        finally { stop(); }
      };
    }
  }

  async isOperationRunning() {
    return Boolean(await redis.exists(`${this.config.redisPrefix}${this.config.lockKeyOperation}`));
  }
}
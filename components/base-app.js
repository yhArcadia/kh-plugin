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

import { rankRender } from '../services/ranking/renderer.js';
import { renderHistory } from '../services/history-renderer.js';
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


  /**
   * 渲染排行榜图片
   * @param {string} gid - 群号
   * @param {string} gname - 群名称
   * @param {number} topN - 显示前 N 名
   * @param {string} rankType - 排行类型
   * @param {string} rankTitle - 排行标题
   * @returns {Promise} 渲染结果
   */
  async rankRender(gid, gname, topN, rankType, rankTitle, renderScale) {
    return rankRender({ gid, gname, topN, rankType, rankTitle, config: this.config, renderScale });
  }

  /**
   * 渲染历史记录图片
   * @param {Object} e - 事件对象
   * @param {string} groupId - 群号
   * @param {string} gname - 群名称
   * @param {Object} member - 成员信息
   * @param {Object} inquirer - 查询者信息
   * @param {Array} fullHistory - 完整历史记录
   * @param {number} [renderLimit=0] - 渲染数量限制，0 表示不限制
   * @param {boolean} [showTimeline=true] - 是否显示时间线
   * @param {number} [commonGroupCount=1] - 共同群数量（含当前群）
   * @param {number} [renderScale] - 可选，覆盖配置的渲染精度
   * @returns {Promise} 渲染结果
   */
  async imgRender(e, groupId, gname, member, inquirer, fullHistory, renderLimit = 0, showTimeline = true, commonGroupCount = 1, renderScale) {
    return renderHistory({
      e,
      groupId,
      gname,
      member,
      inquirer,
      fullHistory,
      renderLimit,
      showTimeline,
      redis,
      config: this.config,
      commonGroupCount,
      renderScale
    });
  }
}
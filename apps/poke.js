/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-23 16:08:53
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-23 19:41:44
 * @FilePath: /kh-plugin/apps/poke.js
 * @Description: 群拍一拍旁听入口
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { BaseApp } from '../components/base-app.js';
import { registerPokeListener } from '../services/poke/reply.js';

export class KhPoke extends BaseApp {
  constructor() {
    super({
      name: 'kh插件-拍一拍',
      dsc: '旁听群拍一拍，轻量展示被拍者最早/最近的身份记录',
      priority: 6000,
      rule: []
    });
    // 使用 Bot.on 旁听
    if (!registerPokeListener(this.Bot || globalThis.Bot)) {
      const retry = setTimeout(() => {
        registerPokeListener(this.Bot || globalThis.Bot);
      }, 5000);
      retry.unref?.();
    }
  }
}

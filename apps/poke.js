/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-23 16:08:53
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-23 22:27:32
 * @FilePath: /kh-plugin/apps/poke.js
 * @Description: 群拍一拍入口
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { handlePokeEvent, registerPokeMessageCounter } from '../services/poke/reply.js';
import { log } from '../utils/logger.js';

export class KhPoke extends plugin {
  constructor() {
    super({
      name: 'kh插件-拍一拍',
      dsc: '旁听群拍一拍，轻量展示被拍者最早/最近的身份记录',
      event: 'notice.group.poke',
      priority: 100
    });
    if (!registerPokeMessageCounter(globalThis.Bot)) {
      const retry = setTimeout(() => {
        registerPokeMessageCounter(globalThis.Bot);
      }, 5000);
      retry.unref?.();
    }
  }

  accept(e) {
    handlePokeEvent(e).catch(err => log.w(`拍一拍处理异常：${err?.message || err}`));
    // 始终返回 false，不截断其他戳一戳插件。
    return false;
  }
}

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-13 16:36:49
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 18:45:35
 * @FilePath: /kh-plugin/utils/footer.js
 * @Description: 图片统一署名
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import cfg from '../../../lib/config/config.js';
import { getPluginVersion } from './plugin-version.js';

export function pluginFooter() {
  return `Created By ${cfg.package.name} v${cfg.package.version} & kh-plugin v${getPluginVersion()}`;
}

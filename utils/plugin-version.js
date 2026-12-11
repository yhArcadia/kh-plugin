/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-11 23:02:11
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-11 23:04:14
 * @FilePath: /kh-plugin/utils/plugin-version.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let _cachedPluginVersion = null;

export function getPluginVersion() {
  if (_cachedPluginVersion === null) {
    _cachedPluginVersion = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8')).version;
  }
  return _cachedPluginVersion;
}

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-19 22:08:13
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-19 22:14:51
 * @FilePath: /kh-plugin/scripts/consent-hash.mjs
 * @Description: 计算data/fulltext.txt文本的SHA-256
 *
 * 用法（在 kh-plugin 根目录执行）：
 *   node scripts/consent-hash.mjs data/fulltext.txt
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import fs from 'node:fs';
import { consentHash } from '../services/message-stats/fulltext.js';

const file = process.argv[2];
const text = file ? fs.readFileSync(file, 'utf8') : fs.readFileSync(0, 'utf8');
process.stdout.write(consentHash(text) + '\n');

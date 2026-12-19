/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-19 22:08:13
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-19 22:10:10
 * @FilePath: /kh-plugin/scripts/consent-hash.mjs
 * @Description:  
 *   用法：
 *   node scripts/consent-hash.mjs data/fulltext.txt
 *   Get-Content data/fulltext.txt -Raw | node scripts/consent-hash.mjs
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import fs from 'node:fs';
import { consentHash } from '../services/message-stats/fulltext.js';

const file = process.argv[2];
const text = file ? fs.readFileSync(file, 'utf8') : fs.readFileSync(0, 'utf8');
process.stdout.write(consentHash(text) + '\n');

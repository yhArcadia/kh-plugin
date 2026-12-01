/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 21:32:33
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 21:42:55
 * @FilePath: /kh-plugin/services/message-stats/artifacts.js
 * @Description: 生成统计库、实际头像目录和插件用户配置的本机备份
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { queryFilter } from './query.js';

function treeSize(dir) {
  let bytes = 4096;
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = path.join(dir, item.name);
    bytes += item.isDirectory() ? treeSize(name) : fs.lstatSync(name).size + 1024;
  }
  return bytes;
}

export function makeArtifact(db, filename, request) {
  const { directory, kind } = request;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stage = fs.mkdtempSync(path.join(directory, '.pending-'));
  const extension = kind === 'backup' ? 'tar.gz' : kind === 'snapshot' ? 'sqlite' : request.format;
  const name = (kind === 'backup' ? 'kh-backup-' : kind === 'snapshot' ? 'text-purge-' : 'message-stats-') + randomUUID() + '.' + extension;
  const partial = path.join(stage, name);
  try {
    if (kind === 'snapshot') {
      const disk = fs.statfsSync(directory);
      const size = (fs.statSync(filename).size + (fs.statSync(filename + '-wal', { throwIfNoEntry: false })?.size || 0)) * 1.2;
      if (disk.bavail * disk.bsize < size + 500 * 1024 ** 2) throw Error('正文快照空间不足，需要约 ' + Math.ceil(size / 1048576) + ' MiB');
      db.prepare('VACUUM INTO ?').run(partial);
    } else if (kind === 'backup') {
      const disk = fs.statfsSync(directory);
      const snapshot = (fs.statSync(filename).size + (fs.statSync(filename + '-wal', { throwIfNoEntry: false })?.size || 0)) * 1.1;
      const needed = Math.ceil((2 * snapshot + treeSize(request.headsDir) + fs.statSync(request.configFile).size) * 1.25);
      if (disk.bavail * disk.bsize < needed + 500 * 1024 ** 2) throw Error('备份空间不足，预估峰值 ' + Math.ceil(needed / 1048576) + ' MiB');
      db.prepare('VACUUM INTO ?').run(path.join(stage, 'message-stats.sqlite'));
      fs.mkdirSync(path.join(stage, 'config'));
      fs.copyFileSync(request.configFile, path.join(stage, 'config', 'config.yaml'));
      execFileSync('tar', ['-czf', partial, '-C', stage, 'message-stats.sqlite', 'config/config.yaml',
        '-C', path.dirname(request.headsDir), path.basename(request.headsDir)], { stdio: 'pipe' });
    } else {
      if (!['csv', 'json'].includes(extension)) throw Error('导出格式无效');
      const { predicate, params } = queryFilter(request);
      const count = db.prepare('SELECT count(*) AS n FROM messages WHERE ' + predicate).get(...params).n;
      const disk = fs.statfsSync(directory);
      const needed = count * (extension === 'json' ? 320 : 144) + 4096;
      if (disk.bavail * disk.bsize < needed + 500 * 1024 ** 2) throw Error('导出空间不足');
      const columns = ['group_id', 'user_id', 'occurred_at', 'primary_type', 'text_chars', 'image_count', 'face_count', 'emoji_count'];
      const rows = db.prepare('SELECT ' + columns.join(',') + ' FROM messages WHERE ' + predicate + ' ORDER BY occurred_at,id');
      const fd = fs.openSync(partial, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, extension === 'json' ? '[' : columns.join(',') + '\r\n');
        let first = true;
        for (const row of rows.iterate(...params)) {
          fs.writeFileSync(fd, extension === 'json' ? (first ? '' : ',') + JSON.stringify(row) : columns.map(k => row[k]).join(',') + '\r\n');
          first = false;
        }
        if (extension === 'json') fs.writeFileSync(fd, ']');
      } finally { fs.closeSync(fd); }
    }
    fs.chmodSync(partial, 0o600);
    const result = path.join(directory, name);
    fs.renameSync(partial, result);
    return { file: result };
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
}

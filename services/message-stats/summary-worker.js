/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 19:22:03
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 21:47:00
 * @FilePath: /kh-plugin/services/message-stats/summary-worker.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { makeArtifact } from './artifacts.js';
import { queryOverview } from './query.js';
import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

const { filename } = workerData;
let db;
try {
  const { DatabaseSync } = await import('node:sqlite');
  db = new DatabaseSync(filename, { readOnly: true });
  if (workerData.query?.kind) {
    parentPort.postMessage(makeArtifact(db, filename, workerData.query));
  } else if (workerData.query) {
    parentPort.postMessage(queryOverview(db, workerData.query));
  } else {
    const total = db.prepare('SELECT count(*) AS n FROM messages').get().n;
    const earliest = db.prepare('SELECT min(occurred_at) AS t FROM messages').get().t;
    const recent = db.prepare('SELECT count(*) AS n FROM messages WHERE occurred_at >= ?')
      .get(Math.floor(Date.now() / 1000) - 7 * 86400).n;
    const size = fs.statSync(filename).size;
    const wal = fs.statSync(filename + '-wal', { throwIfNoEntry: false })?.size ?? 0;
    const texts = db.prepare('SELECT count(*) AS n FROM message_texts').get().n;
    parentPort.postMessage({ texts, total, earliest, recent, size, wal });
  }
} finally {
  db?.close();
}

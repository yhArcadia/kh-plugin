/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 20:13:11
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 20:44:46
 * @FilePath: /kh-plugin/apps/message-stats.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { bodyScale, screenshot } from '../components/render.js';
import { randomUUID } from 'node:crypto';
import { config } from '../components/runtime.js';
import { statsDbPath } from '../components/paths.js';
import { isDivingGroup, isGroupAllowed } from '../utils/group-policy.js';
import { log } from '../utils/logger.js';
import { parseQuery } from '../services/message-stats/query.js';
import { backfillGroup } from '../services/message-stats/backfill.js';
import { currentRecorder, readStats } from '../services/message-stats/listener.js';

let running = 0;
export class MessageStats extends plugin {
  constructor() {
    super({
      name: 'kh插件-发言统计', dsc: '查询群成员发言概览', event: 'message', priority: 5000,
      rule: [{ reg: '^#?(?:发言统计|kh发言)', fnc: 'overview' }, { reg: '^#kh补录(?:\\s*\\d+天)?$', fnc: 'backfill' }]
    });
  }

  async backfill(e) {
    if (!e.isMaster || !e.group_id || isDivingGroup(e, config)) return false;
    const days = Number(e.msg.match(/(\d+)天$/)?.[1] ?? config.messageStatsRetentionDays);
    try {
      const result = await backfillGroup(currentRecorder(), e.group, e.group_id, e.self_id, days);
      await e.reply(result);
    } catch (err) {
      log.w('群发言补录未完成', err);
      await e.reply('补录未完成：' + err.message);
    }
    return true;
  }

  async overview(e) {
    if (isDivingGroup(e, config) || config.userBlacklist.includes(Number(e.user_id))) return false;
    let request;
    try { request = parseQuery(e, config); }
    catch (err) { await e.reply(err.message); return true; }
    if (!isGroupAllowed(request.groupId, config)) { await e.reply('该群不在插件允许范围'); return true; }
    if (running >= 2) { await e.reply('发言统计正在查询，请稍后再试'); return true; }
    running++;
    try {
      const data = await readStats(statsDbPath, request);
      const target = data.name || '全群';
      const peak = data.hours.indexOf(Math.max(...data.hours));
      const lines = [target + ' · 发言统计（' + request.range + '）',
      '消息 ' + data.total + ' 条，文字 ' + data.chars + ' 字，图片 ' + data.images + ' 张，表情 ' + data.faces + ' 个'];
      if (request.type) lines.push('按消息主类型筛选：' + request.type);
      if (data.total) lines.push('活跃 ' + Object.keys(data.dates).length + ' 天，最活跃时段 ' + peak + ':00–' + (peak + 1) + ':00（北京时间）');
      else lines.push('这段时间内没有符合条件的已采集记录');
      let response = lines.join('\n');
      let timer;
      try {
        const days = [];
        const end = new Date((request.end - 1 + 28800) * 1000);
        for (let offset = 29; offset >= 0; offset--) {
          const date = new Date(end.getTime() - offset * 86400000);
          const key = date.toISOString().slice(0, 10).replaceAll('-', '');
          const count = data.dates[key] || 0;
          days.push({
            label: key.slice(4, 6) + '/' + key.slice(6), count,
            outside: Math.floor(date.getTime() / 1000) - 28800 < request.start
          });
        }
        const peakCount = Math.max(1, ...data.hours);
        const names = { text: '文字', image: '图片', face: '表情', mface: '动画表情', record: '语音', video: '视频', file: '文件', forward: '转发', card: '卡片', reply: '回复', at: '提及', poke: '戳一戳', other: '其他' };
        const image = await Promise.race([
          screenshot('stats-overview', randomUUID(), {
            target, range: request.range,
            filter: names[request.type] || request.type, data, days, scale: bodyScale(config.renderScale),
            hours: data.hours.map((n, h) => ({ h, height: Math.round(n / peakCount * 100) })),
            types: Object.entries(data.types).sort((a, b) => b[1] - a[1]).map(([key, n]) => ({ label: names[key] || key, n }))
          }),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('渲染超时')), 15000); })
        ]);
        if (image) response = image;
      } catch (err) { log.w('发言概览卡降级为文字', err); }
      finally { clearTimeout(timer); }
      if (request.privateReply && e.message_type !== 'private') {
        try {
          const result = await e.bot.pickFriend(e.user_id).sendMsg(response);
          if (!result) throw new Error('私发未确认');
        } catch { await e.reply('私发统计失败，请检查与 Bot 的好友关系'); }
      } else await e.reply(response);
    } catch (err) {
      log.w('发言统计概览读取失败', err);
      await e.reply('暂时无法读取统计库，请主人用 #kh统计 查看采集状态');
    } finally { running--; }
    return true;
  }
}

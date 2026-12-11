/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-11-30 20:13:11
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-11-30 21:46:09
 * @FilePath: /kh-plugin/services/message-stats/query.js
 * @Description: 发言统计查询解析
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

const day = 86400;
const aliases = new Map(Object.entries({
  文字: 'text', 图片: 'image', 表情: 'face', 动画表情: 'mface', 语音: 'record', 视频: 'video',
  文件: 'file', 转发: 'forward', 卡片: 'card', 回复: 'reply', 提及: 'at', 戳一戳: 'poke',
  JSON: 'json', XML: 'xml', 其他: 'other'
}));

export function dateRange(label, now) {
  const today = Math.floor((now + 8 * 3600) / day) * day - 8 * 3600;
  if (label === '本月' || label === '上月') {
    const date = new Date((today + 8 * 3600) * 1000);
    const beginning = offset => Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1) / 1000 - 8 * 3600;
    return label === '本月' ? [beginning(0), now + 1] : [beginning(-1), beginning(0)];
  }
  const days = label === '一年' ? 365 : Number(label.slice(0, -1));
  if (days < 1 || days > 366) throw new Error('查询范围须为 1 至 366 天');
  return [today - (days - 1) * day, now + 1];
}

export function parseQuery(e, config, now = Math.floor(Date.now() / 1000)) {
  const args = (e.msg || '').replace(/^#?(?:发言统计|kh发言)/i, '').trim().split(/\s+/).filter(Boolean);
  if (String(e.at).toLowerCase() === 'all') throw new Error('@全体不能作为查询对象，请 @ 具体成员');
  let groupId = Number(e.group_id), userId = Number(e.at || e.user_id);
  let range = '30天', type, wholeGroup = false, explicitUser = Boolean(e.at);
  for (const arg of args) {
    if (arg === '群') wholeGroup = true;
    else if (/^群号=\d+$/.test(arg)) groupId = Number(arg.slice(3));
    else if (/^成员=\d+$/.test(arg)) { userId = Number(arg.slice(3)); explicitUser = true; }
    else if (/^(\d+天|本月|上月|一年)$/.test(arg)) range = arg;
    else if (arg.startsWith('类型=') && aliases.has(arg.slice(3))) type = aliases.get(arg.slice(3));
    else throw new Error('用法：#发言统计 [群或@成员] [7天/本月/上月/一年] [类型=图片]');
  }
  if (!Number.isSafeInteger(groupId) || groupId <= 0) throw new Error('请在群内查询，主人也可指定 群号=群号码');
  if (wholeGroup && explicitUser) throw new Error('群概览和成员查询请分别使用');
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('成员号码无效');
  const crossGroup = groupId !== Number(e.group_id);
  if (crossGroup && !e.isMaster) throw new Error('指定其他群仅限 Bot 主人');
  const other = !wholeGroup && userId !== Number(e.user_id);
  const admin = !crossGroup && (e.member?.is_owner === true || e.member?.is_admin === true ||
    ['owner', 'admin'].includes(e.sender?.role));
  if (other && !(config.messageStatsOthersDetail === 'master' && e.isMaster ||
    config.messageStatsOthersDetail === 'admin' && (e.isMaster || admin))) {
    throw new Error('当前权限不允许查询他人的发言统计');
  }
  const [start, end] = dateRange(range, now);
  return { groupId, userId: wholeGroup ? null : userId, type, range, start, end, privateReply: crossGroup || other };
}

export function queryFilter(request) {
  const { groupId, userId, type, start, end } = request;
  const where = ['group_id=?', 'occurred_at>=?', 'occurred_at<?'];
  const params = [groupId, start, end];
  if (userId !== null) { where.push('user_id=?'); params.push(userId); }
  if (type) { where.push('primary_type=?'); params.push(type); }
  return { predicate: where.join(' AND '), params };
}

export function queryOverview(db, request) {
  const { userId, groupId } = request;
  const { predicate, params } = queryFilter(request);
  if (request.view === 'trend') {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='stats_daily'").get()) return { trend:[], available:false };
    const filters=['group_id=?'], args=[groupId];
    if (userId!==null) {filters.push('user_id=?');args.push(userId);}
    if (!request.allMonths) {
      const date=t=>Number(new Date((t+28800)*1000).toISOString().slice(0,10).replaceAll('-',''));
      filters.push('bucket BETWEEN ? AND ?');args.push(date(request.start),date(request.end-1));
    }
    const trend=db.prepare('SELECT CAST(bucket/100 AS INTEGER) AS month,sum(messages) AS n,sum(chars) AS chars FROM stats_daily WHERE '+
      filters.join(' AND ')+' GROUP BY month ORDER BY month DESC LIMIT 24').all(...args);
    return {trend,available:true};
  }
  if (request.view === 'ranking') {
    const ranking = db.prepare(`SELECT m.user_id, count(*) AS n,
      coalesce(nullif(g.latest_card,''),nullif(g.latest_nickname,''),cast(m.user_id AS TEXT)) AS name
      FROM (SELECT group_id,user_id FROM messages WHERE ` + predicate + `) m
      LEFT JOIN group_members g ON g.group_id=m.group_id AND g.user_id=m.user_id
      GROUP BY m.group_id,m.user_id ORDER BY n DESC,m.user_id LIMIT 20`).all(...params);
    return { ranking };
  }
  const rows = db.prepare(`SELECT local_hour, primary_type, count(*) n, sum(text_chars) chars,
    sum(image_count) images, sum(face_count + emoji_count) faces FROM messages WHERE ` +
    predicate + ' GROUP BY local_hour, primary_type').all(...params);
  const result = { total: 0, chars: 0, images: 0, faces: 0, hours: Array(24).fill(0), dates: {}, months: {}, types: {} };
  if (request.view === 'heatmap') result.bands = {};
  for (const row of rows) {
    result.total += row.n;
    result.chars += row.chars;
    result.images += row.images;
    result.faces += row.faces;
    result.hours[row.local_hour % 100] += row.n;
    const date = Math.floor(row.local_hour / 100), month = Math.floor(date / 100);
    if (result.bands) {
      const bands = result.bands[date] ??= [0,0,0,0];
      bands[Math.floor(row.local_hour % 100 / 6)] += row.n;
    }
    result.dates[date] = (result.dates[date] || 0) + row.n;
    result.months[month] = (result.months[month] || 0) + row.n;
    result.types[row.primary_type] = (result.types[row.primary_type] || 0) + row.n;
  }
  if (userId !== null) {
    const member = db.prepare('SELECT latest_card,latest_nickname FROM group_members WHERE group_id=? AND user_id=?').get(groupId, userId);
    result.name = member?.latest_card || member?.latest_nickname || String(userId);
  }
  return result;
}

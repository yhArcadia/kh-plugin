/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-14 17:39:04
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 19:26:21
 * @FilePath: /kh-plugin/services/message-stats/wordcloud.js
 * @Description: 词云生成
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { isFulltextEnabled } from './fulltext.js';
import { notBotSql, exclusionSignature } from './bots.js';
import { dictWords, dictSignature } from './wordcloud-dict.js';

const CACHE_TTL = 20 * 60 * 1000;
const MAX_TEXTS = 80000;
const cache = new Map();

// 常见无意义高频词（jieba 分词后仍是实词但没信息量的）
const STOP_WORDS = new Set([
  '我们 你们 他们 她们 这个 那个 就是 不是 没有 可以 什么 怎么 这样 那样 一个 现在 今天 感觉 真的 已经 还是 ',
  '因为 所以 但是 如果 然后 时候 自己 知道 觉得 应该 可能 东西 事情 问题 哈哈 哈哈哈 为什么 怎么样 这种 ',
  '那种 这么 那么 一下 一样 起来 出来 过来 进去 你好 谢谢 抱歉 没事 有点 一点 很多 多少 几个 而已 之类 反正 ',
  '确实 直接 只能 还要 不会 不能 不要 需要 好看 好吧 好的 属于 只是 其实 目前 之后 之前 刚才 ',
  '一直 总是 经常 偶尔 大概 必须 一定 真的 或者 开始 还有 无法 不过 看看 正在 要是 好像 只有 而且 ',
  '看到 这些 那些 有没有 主要 不用 两个 容易 有人 基本 完全 便宜 具体 的话 是不是 大家 别人 里面 外面 上面 ',
  '下面 马上 一般 两个 个人 内容 判定 核实 事实 ',
  '主张 结果 查收 给你 给我 好像 容易 不用 不了 甚至 我去 好像 真的 可能 应该 知道 觉得 东西 事情 问题 ',
  '情况 方式 方法 部分 地方 时候 目前 以后 以前 现在 今天 明天 昨天 晚上 早上 中午 下午 ',
  '全部 直接 一下 时候 记得 应该 知道 已经 好像 分钟 自己 时间 小时 今天 之前 万次 天天 出来 东西 多少 然后 可能 里面 不用 开始 一天 哪里 大家 围着',
  '游玩 生活 ',
  '群里 员 '
].join(' ').split(/\s+/));

// 群聊常见黑话/游戏词，配合群友名片一起注入 jieba 自定义词典
const EXTRA_WORDS = [
  '原神', '抽卡', '卡池', '保底', '歪了', '欧了', '非酋', '欧皇', '深渊', '圣遗物', '树脂', '配队',
  '伤害', '词条', '天赋', '命座', '武器', '面板', '大豪斯', '难绷', '绷不住', '抽象', '离谱',
  '逆天', '破防', '急了', '乐子', '整活', '摆烂', '摸鱼', '水群', '整点', '好家伙', '笑死',
  '鸣潮', '崩铁', '绝区零', '剑网三', '三角洲', '明日方舟', '王者', '联盟', '永劫', '吃鸡',
  '氪金', '皮肤', '抽奖', '开箱', '战绩', '上分', '掉分', '排位', '匹配', '外挂', '封号',
  '服务器', '内存', '显卡', '硬盘', '主板', '装机', '跑分', '散热', '电源', '机箱',
  '疯狂星期四'
];

for (const word of [
  '全部 原来 围着 一次 一起 哪里 距离 ',
  '上次 ',
  '关系网 ',
  '以前 今天 明天 昨天 晚上 早上 中午 下午 ',
  '看到 觉得 知道 现在 可以 应该 可能 真的 已经 还是 因为 ',
  '所以 但是 如果 然后 时候 自己 感觉 今天 一个 什么 怎么 这样 那样 就是 不是 没有 我们 你们 他们 这个 那个 ',
  '一下 一样 起来 出来 过来 进去 你好 谢谢 抱歉 没事 有点 一点 很多 多少 几个 而已 之类 反正 确实 直接 只能 ',
  '还要 不会 不能 不要 需要 好吧 好的 属于 只是 其实 一直 总是 经常 偶尔 必须 一定'
].join(' ').split(/\s+/)) STOP_WORDS.add(word);

const BAD_CHARS = new Set('的了是吗么这那就都还也我没在有和你他她它们很太更最把被给让对从到于为以而且却才又再个些种呢吧啊呀哦嗯诶哈哇嘛啦咯噢嘿喂哎唉'.split(''));

let jiebaPromise = null;
const customLoaded = new Set();

// 可选依赖：加载失败时回退到 Intl.Segmenter
async function ensureJieba() {
  if (!jiebaPromise) {
    jiebaPromise = (async () => {
      try {
        const { Jieba } = await import('@node-rs/jieba');
        const { dict } = await import('@node-rs/jieba/dict.js');
        return Jieba.withDict(dict);
      } catch {
        return null;
      }
    })();
  }
  return jiebaPromise;
}

function sanitizeName(raw) {
  const text = String(raw ?? '').trim();
  const runs = text.match(/[\u4e00-\u9fffA-Za-z0-9]{2,12}/g) || [];
  return runs.filter(run => run.length >= 2);
}

function loadCustomWords(jieba, words) {
  const fresh = [];
  for (const word of words) {
    if (!word || word.length < 2 || word.length > 12 || customLoaded.has(word)) continue;
    if (!/^[\u4e00-\u9fffA-Za-z0-9]+$/.test(word)) continue;
    customLoaded.add(word);
    fresh.push(word);
  }
  if (!fresh.length) return false;
  try {
    jieba.loadDict(Buffer.from(fresh.map(word => word + ' 100 n').join('\n')));
    return true;
  } catch {
    for (const word of fresh) customLoaded.delete(word);
    return false;
  }
}

function usableWord(word, stopWords = STOP_WORDS) {
  if (!word) return false;
  if (/^[0-9]+$/.test(word)) return false;
  if (/^[\u4e00-\u9fff]+$/.test(word)) {
    if (word.length < 2 || word.length > 8) return false;
    if ([...word].some(ch => BAD_CHARS.has(ch))) return false;
    return !stopWords.has(word);
  }
  if (/^[A-Za-z][A-Za-z0-9]{1,11}$/.test(word)) {
    const lower = word.toLowerCase();
    if (['http', 'https', 'www', 'com', 'cn', 'html', 'jpg', 'png', 'gif', 'mp4'].includes(lower)) return false;
    return !stopWords.has(lower);
  }
  return false;
}

function cleanText(text) {
  return String(text ?? '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\[CQ:[^\]]*\]/g, ' ')
    .replace(/[\u0000-\u001f]/g, ' ');
}

// 回退分词：Intl.Segmenter + 单字合并（没有 jieba 时用）
function fallbackTokens(text, stopWords = STOP_WORDS) {
  const seg = new Intl.Segmenter('zh', { granularity: 'word' });
  const out = [];
  let singles = [];
  const flush = () => {
    if (singles.length >= 2) {
      for (let i = 0; i + 1 < singles.length; i++) {
        const word = singles[i] + singles[i + 1];
        if (usableWord(word, stopWords)) out.push(word);
      }
    }
    singles = [];
  };
  for (const part of seg.segment(cleanText(text))) {
    const word = part.segment.trim();
    if (!word || !/[\u4e00-\u9fffA-Za-z0-9]/.test(word)) { flush(); continue; }
    if (/^[A-Za-z0-9]+$/.test(word)) {
      flush();
      if (word.length >= 2) out.push(word.toLowerCase());
      continue;
    }
    if (/^[\u4e00-\u9fff]+$/.test(word)) {
      if (word.length === 1) singles.push(word);
      else { flush(); if (usableWord(word)) out.push(word); }
      continue;
    }
    flush();
  }
  flush();
  return out;
}

function loadTexts(store, gid, start, end, userId, limit) {
  const params = [gid, start, end];
  let sql = 'SELECT text FROM message_texts WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND ' + notBotSql('user_id', userId ? [userId] : []);
  if (userId) { sql += ' AND user_id=?'; params.push(userId); }
  sql += ' ORDER BY occurred_at DESC LIMIT ' + (limit + 1);
  return store.read(sql, params);
}

function cacheKey(gid, userId, start, end, stat) {
  return [gid, userId || 0, start, end, stat?.n || 0, stat?.first || 0, stat?.last || 0, exclusionSignature(), dictSignature()].join(':');
}

export function canWordCloud(config, gid) {
  if (!isFulltextEnabled()) return false;
  if (!config?.messageStatsRetainText) return false;
  const groups = config.messageStatsTextGroups || [];
  return groups.length === 0 || groups.includes(Number(gid));
}

export async function buildWordCloud(store, gid, {
  start = 0, end = Math.floor(Date.now() / 1000) + 1, userId = null, config = null, top = 300, minCount = null
} = {}) {
  const numericGid = Number(gid);
  const targetId = userId ? Number(userId) : null;
  if (!canWordCloud(config, numericGid)) {
    return { enabled: false, words: [], totalTexts: 0, dataFrom: 0, dataTo: 0, source: 'off', note: '正文留存未开启' };
  }
  const statParams = [numericGid, start, end];
  let statSql = 'SELECT COUNT(*) AS n, MIN(occurred_at) AS first, MAX(occurred_at) AS last FROM message_texts WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND ' + notBotSql('user_id', targetId ? [targetId] : []);
  if (targetId) { statSql += ' AND user_id=?'; statParams.push(targetId); }
  const stat = store.read(statSql, statParams)[0] || { n: 0, first: 0, last: 0 };
  const key = cacheKey(numericGid, targetId, start, end, stat);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.value;

  const rows = loadTexts(store, numericGid, start, end, targetId, MAX_TEXTS);
  const sampled = rows.length > MAX_TEXTS;
  const texts = sampled ? rows.slice(0, MAX_TEXTS) : rows;
  const totalTexts = Number(stat.n) || texts.length;

  const stopWords = new Set([...STOP_WORDS, ...dictWords('stop')]);
  const extraWords = dictWords('custom');
  const jieba = await ensureJieba();
  const names = [];
  try {
    const memberNames = store.memberNames(numericGid) || new Map();
    for (const name of memberNames.values()) names.push(...sanitizeName(name));
  } catch { /* ignore */ }

  const counts = new Map();
  let source = 'jieba';
  if (jieba) {
    loadCustomWords(jieba, [...EXTRA_WORDS, ...names, ...extraWords]);
    for (const row of texts) {
      for (const raw of jieba.cut(cleanText(row.text))) {
        const word = /^[A-Za-z]/.test(raw) ? raw.toLowerCase() : raw;
        if (!usableWord(word, stopWords)) continue;
        counts.set(word, (counts.get(word) || 0) + 1);
      }
    }
  } else {
    source = 'segmenter';
    for (const row of texts) {
      for (const word of fallbackTokens(row.text, stopWords)) {
        if (stopWords.has(word)) continue;
        counts.set(word, (counts.get(word) || 0) + 1);
      }
    }
  }

  const threshold = Number.isSafeInteger(minCount) && minCount > 0 ? minCount : (targetId ? 2 : 3);
  const words = [...counts.entries()]
    .filter(([, count]) => count >= threshold)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, top)
    .map(([text, count], index) => ({ text, count, rank: index + 1 }));
  const max = words[0]?.count || 1;
  for (const word of words) word.weight = Math.round((word.count / max) * 100) / 100;

  const value = {
    enabled: true,
    source,
    totalTexts,
    dataFrom: Number(stat.first) || 0,
    dataTo: Number(stat.last) || 0,
    sampled,
    words,
    note: sampled ? '已取样前 ' + MAX_TEXTS + ' 条正文' : '基于已留存正文'
  };
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 200) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) cache.delete(oldest[0]);
  }
  return value;
}

// 关键词使用情况：按“正文包含该词”统计群里各成员的出现次数（英文不区分大小写）
export async function buildWordUsage(store, gid, {
  start = 0, end = Math.floor(Date.now() / 1000) + 1, word = '', config = null, limit = 100
} = {}) {
  const numericGid = Number(gid);
  const keyword = String(word ?? '').trim();
  if (!canWordCloud(config, numericGid)) {
    return { enabled: false, word: keyword, users: [], userCount: 0, totalCount: 0, totalMessages: 0, dataFrom: 0, dataTo: 0, source: 'off', note: '正文留存未开启' };
  }
  if (!keyword) {
    return { enabled: true, word: '', users: [], userCount: 0, totalCount: 0, totalMessages: 0, dataFrom: 0, dataTo: 0, note: '关键词为空' };
  }
  const rows = store.read(
    'SELECT user_id, text FROM message_texts WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND ' + notBotSql('user_id') +
    ' ORDER BY occurred_at DESC LIMIT ' + (MAX_TEXTS + 1),
    [numericGid, start, end]
  );
  const stat = store.read(
    'SELECT MIN(occurred_at) AS first, MAX(occurred_at) AS last FROM message_texts WHERE group_id=? AND occurred_at>=? AND occurred_at<? AND ' + notBotSql('user_id'),
    [numericGid, start, end]
  )[0] || {};
  const sampled = rows.length > MAX_TEXTS;
  const texts = sampled ? rows.slice(0, MAX_TEXTS) : rows;
  const needle = keyword.toLowerCase();
  const counts = new Map();
  let totalCount = 0, totalMessages = 0;
  for (const row of texts) {
    const text = cleanText(row.text).toLowerCase();
    if (!text.includes(needle)) continue;
    let count = 0, from = 0;
    while (true) {
      const at = text.indexOf(needle, from);
      if (at < 0) break;
      count++;
      from = at + needle.length;
    }
    if (!count) continue;
    totalCount += count;
    totalMessages++;
    const uid = Number(row.user_id);
    counts.set(uid, (counts.get(uid) || 0) + count);
  }
  let names = new Map();
  try { names = store.memberNames(numericGid) || new Map(); } catch { /* ignore */ }
  const sorted = [...counts.entries()]
    .map(([id, count]) => ({ id, name: names.get(id) || names.get(String(id)) || String(id), count }))
    .sort((a, b) => (b.count - a.count) || (a.id - b.id));
  return {
    enabled: true,
    word: keyword,
    users: sorted.slice(0, Math.max(1, Number(limit) || 100)),
    userCount: sorted.length,
    totalCount,
    totalMessages,
    dataFrom: Number(stat.first) || 0,
    dataTo: Number(stat.last) || 0,
    sampled,
    note: sampled ? '已取样最近 ' + MAX_TEXTS + ' 条正文' : '基于已留存正文'
  };
}

/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-15 16:25:14
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-20 01:56:38
 * @FilePath: /kh-plugin/tests/message-stats.test.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { canRetainText, normalizeGroupMessage } from '../services/message-stats/event.js';
import { __setFulltextEnabledForTests, checkFulltextFile, consentHash, normalizeConsentText } from '../services/message-stats/fulltext.js';
import { initialSchema, textSchema } from '../services/message-stats/schema.js';
import { parseQuery } from '../services/message-stats/query.js';
import { buildFocusGraph, buildRelationBoard, buildRelationGraph, parseRelationGraphArgs, withMutualAvatars } from '../services/message-stats/relations.js';
import { buildGroupStats, buildMemberStats, parseStatsArgs } from '../services/message-stats/report.js';
import { buildRhythmBoard } from '../services/message-stats/rhythm.js';
import { buildGapReport } from '../services/message-stats/gap-report.js';
import { addDictWords, removeDictWords, dictWords, dictSignature, parseWordCommand, __setDictFileForTests } from '../services/message-stats/wordcloud-dict.js';
import { canQueryMember } from '../utils/permission-policy.js';
import { defaultConfig, normalizeStatsConfig } from '../components/config.js';
import { isExcludedUin, addBotAccounts, removeBotAccounts, notBotSql, buildBotViewRows, buildQqMosaic, __setBotsFileForTests } from '../services/message-stats/bots.js';
import { buildWordCloud, buildWordUsage, canWordCloud } from '../services/message-stats/wordcloud.js';
import { attachMemberAvatars, buildHeadIndex, parseHeadFileName } from '../utils/member-avatar.js';
import { readStats } from '../services/message-stats/listener.js';
import { scheduleBackfill } from '../services/message-stats/history-scheduler.js';
import { backfillGroup, backfillCoverage, noteHistoryFloor } from '../services/message-stats/backfill.js';
import { gapsFor, mergeIntervals } from '../services/message-stats/coverage.js';
import { probeGroups, startLiveCoverage } from '../services/message-stats/live.js';
import { __resetHistoryGuardForTests, isRiskError, trip, ensureRequest, snapshot, historyDelay } from '../services/message-stats/history-guard.js';
import { MessageRecorder } from '../services/message-stats/recorder.js';
import { openStore } from '../services/message-stats/store.js';
import { registerMessageStats, messageStatsStatus } from '../services/message-stats/listener.js';

const Driver = await import('node:sqlite').then(m => m.DatabaseSync, () => null);
__setFulltextEnabledForTests(true);
const config = () => ({ messageStatsEnabled: true, messageStatsRetentionDays: 730,
  messageStatsRetainText: true, messageStatsExcludeGroups: [], userBlacklist: [], groupBlacklist: [] });
const allowed = (gid, cfg) => !cfg.groupBlacklist.includes(gid);
const event = (overrides = {}) => ({ message_type: 'group', self_id: '99', group_id: 21, user_id: 7,
  message_id: 12, time: 1764518400, message: [{ type: 'text', text: ' 好😀 ' }], ...overrides });
const parse = e => normalizeGroupMessage(e, config(), allowed);

function options(t) {
  __resetHistoryGuardForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-stats-test-'));
  t.after(() => {
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path.join(dir, 'stats.sqlite' + suffix), { force: true });
    fs.rmdirSync(dir);
  });
  return { filename: path.join(dir, 'stats.sqlite'), config: config(), isGroupAllowed: allowed,
    diskSpace: () => 2 ** 32, log() {}, notify() {} };
}

test('at and reply mentions normalize targets, @全体 and counts', () => {
  __setFulltextEnabledForTests(false);
  const row = parse(event({ message: [
    { type: 'at', qq: 'all' }, { type: 'at', qq: 12345 }, { type: 'at', qq: '12345' },
    { type: 'at' }, { type: 'reply', id: 777 }, { type: 'text', text: 'hi' }
  ] }));
  const find = (kind, target) => row.mentions.find(item => item.kind === kind && item.target_id === target);
  assert.deepEqual({ ...find('at', 12345) }, { kind: 'at', target_id: 12345, n: 2 });
  assert.deepEqual({ ...find('at_all', -1) }, { kind: 'at_all', target_id: -1, n: 1 });
  assert.deepEqual({ ...find('reply', 0) }, { kind: 'reply', target_id: 0, n: 1, target_message_id: '777' });
  assert.equal(row.mentions.length, 3);
  assert.equal(parse(event({ message: [{ type: 'text', text: 'hi' }] })).mentions.length, 0);
  __setFulltextEnabledForTests(true);
});

test('OneBot group filtering, mixed segment counts and Shanghai date boundary', () => {
  __setFulltextEnabledForTests(false);
  const row = parse(event({ time: Date.UTC(2026, 10, 30, 16) / 1000, message: [
    { type: 'text', text: ' 好😀 ' }, { type: 'face' }, { type: 'mface' }, { type: 'image', url: 'private' },
    { type: 'at', qq: 'all' }, { type: 'forward' }, { type: 'json', data: '{"app":"com.tencent.miniapp"}' }
  ] }));
  assert.equal(row.local_hour, 2026120100);
  assert.equal(row.primary_type, 'text');
  assert.equal(row.text_chars, 2);
  assert.equal(row.card_kind, 'miniapp');
  assert.equal(row.segment_count, 7);
  assert.equal(row.type_mask, 1|2|4|8|16|512|1024|8192);
  assert.ok(!JSON.stringify(row).includes('好') && !JSON.stringify(row).includes('private'));
  for (const excluded of [{ self_id: '7' }, { message_type: 'private' }, { anonymous: {} },
    { guild_id: 1 }, { channel_id: 'abc' }, { user_id: 'bad' }, { sub_type: 'anonymous' }]) {
    assert.equal(parse(event(excluded)), null);
  }
  for (const rule of [{ messageStatsEnabled: false }, { messageStatsExcludeGroups: [21] },
    { groupBlacklist: [21] }, { userBlacklist: [7] }]) {
    assert.equal(normalizeGroupMessage(event(), { ...config(), ...rule }, allowed), null);
  }
  __setFulltextEnabledForTests(true);
});

test('fulltext consent gate normalizes BOM and one trailing newline', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-fulltext-test-'));
  const file = path.join(dir, 'fulltext.txt');
  try {
    assert.equal(normalizeConsentText('\uFEFFabc\r\n'), 'abc');
    const hash = consentHash('abc');
    fs.writeFileSync(file, 'abc\r\n');
    assert.equal(checkFulltextFile(file, hash), true);
    fs.writeFileSync(file, 'abc\n\n');
    assert.equal(checkFulltextFile(file, hash), false);
    fs.writeFileSync(file, 'abcd');
    assert.equal(checkFulltextFile(file, hash), false);
    __setFulltextEnabledForTests(false);
    assert.equal(canRetainText({ messageStatsEnabled: true, messageStatsTextGroups: [], messageStatsRetainText: true }, 21), false);
    __setFulltextEnabledForTests(true);
    assert.equal(canRetainText({ messageStatsEnabled: true, messageStatsTextGroups: [], messageStatsRetainText: true }, 21), true);
    assert.equal(canRetainText({ messageStatsEnabled: true, messageStatsTextGroups: [], messageStatsRetainText: false }, 21), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    __setFulltextEnabledForTests(true);
  }
});

test('stats templates inject bundled font CSS', async () => {
  const template = (await import('art-template')).default;
  const root = fileURLToPath(new URL('../resources/template/', import.meta.url));
  for (const name of ['stats-group', 'stats-member']) {
    const html = template.render(fs.readFileSync(path.join(root, name + '.html'), 'utf8'), {
      khFontCss: 'FONT_MARKER', scale: '', target: '群', range: '30天', filter: '',
      data: { total: 0, chars: 0, images: 0, faces: 0 }, hours: [], days: [], types: [], calendar: []
    });
    assert.ok(html.includes('FONT_MARKER'), name + ' should inject khFontCss');
    assert.ok(!html.includes('@khFontCss'), name + ' should not leave literal @khFontCss');
  }
  const relation = template.render(fs.readFileSync(path.join(root, 'stats-relation.html'), 'utf8'), {
    khFontCss: 'FONT_MARKER', scale: '', target: '群', rangeText: '30天', stats: '',
    total: 3, kinds: { at: 2, reply: 1 }, people: 2,
    nodes: [{ id: 1, name: '甲', index: 1, in: 1, out: 2, total: 3, focus: 1 }],
    lines: [{ from: 1, to: 2, n: 2 }],
    mutual: [{ a: 1, b: 2, aName: '甲', bName: '乙', nA: 2, nB: 1, n: 3 }]
  });
  assert.ok(relation.includes('FONT_MARKER'), 'stats-relation should inject khFontCss');
  assert.ok(!relation.includes('@khFontCss'), 'stats-relation should not leave literal @khFontCss');
  assert.ok(relation.includes('data-name="甲"'), 'stats-relation should serialize node names into the data bridge');
  assert.ok(relation.includes('data-focus="1"'), 'stats-relation should mark the focus node');
  assert.ok(relation.includes('甲 ↔') || relation.includes('甲'), 'stats-relation should render names');
});

test('bundledFontCss defines KHUnified VF, KHEmoji, disjoint emoji-free ranges, and avoids * !important', async () => {
  const { bundledFontCss } = await import('../components/render.js');
  const { fileURLToPath: toPath } = await import('node:url');
  const css = bundledFontCss();

  assert.ok(css.includes('font-family:"KHUnified"'), 'should define KHUnified');
  assert.ok(css.includes('font-family:"KHEmoji"'), 'should define KHEmoji');
  assert.ok(!/\*\s*\{[^}]*font-family:[^}]*!important/i.test(css), 'should not override all elements with !important');

  const sansMatch = css.match(/--kh-font-sans:([^;]+);/);
  assert.ok(sansMatch, 'should define --kh-font-sans');
  const stack = sansMatch[1];
  const idxUnified = stack.indexOf('"KHUnified"');
  const idxKHEmoji = stack.indexOf('"KHEmoji"');
  const idxApple = stack.indexOf('"Apple Color Emoji"');
  const idxSegoe = stack.indexOf('"Segoe UI Emoji"');
  const idxNotoEmoji = stack.indexOf('"Noto Color Emoji"');
  const idxNotoCjk = stack.indexOf('"Noto Sans CJK SC"');
  assert.ok(idxUnified >= 0 && idxKHEmoji > idxUnified, 'KHEmoji should come after KHUnified');
  assert.ok(idxApple > idxKHEmoji && idxSegoe > idxApple && idxNotoEmoji > idxSegoe, 'cross-platform emoji fonts should follow KHEmoji');
  assert.ok(idxNotoCjk > idxNotoEmoji, 'Noto Sans CJK SC should come after emoji fonts');

  const faces = [...css.matchAll(/@font-face\{[^}]+\}/g)].map(m => m[0]);
  const robotoFaces = faces.filter(f => f.includes('/roboto-vf/'));
  const cjkFaces = faces.filter(f => f.includes('/noto-sans-sc-vf/'));
  const emojiFaces = faces.filter(f => f.includes('/noto-color-emoji-v50/'));
  assert.ok(robotoFaces.length >= 7, 'should include roboto-vf WOFF2 faces');
  assert.ok(cjkFaces.length >= 50, 'should include noto-sans-sc-vf WOFF2 faces');
  assert.equal(emojiFaces.length, 11, 'should include 11 noto-color-emoji-v50 WOFF2 faces');

  for (const face of faces) {
    assert.ok(face.includes('font-weight:100 900'), 'all VF/emoji faces should span weights 100-900');
    assert.ok(face.includes('font-display:block'), 'all faces should use font-display:block');
    const urlMatch = face.match(/url\("(file:\/\/[^"]+)"\)/);
    assert.ok(urlMatch, 'face should reference a file:// URL');
    assert.ok(fs.existsSync(toPath(urlMatch[1])), `font file should exist: ${urlMatch[1]}`);
  }

  const parseCodepoints = face => {
    const m = face.match(/unicode-range:([^;]+);/);
    assert.ok(m, 'face should have unicode-range');
    const out = [];
    for (const part of m[1].split(',')) {
      const clean = part.trim().replace(/^U\+/i, '');
      const [start, end = start] = clean.split('-');
      const a = parseInt(start, 16);
      const b = parseInt(end, 16);
      for (let cp = a; cp <= b; cp++) out.push(cp);
    }
    return out;
  };
  const robotoSet = new Set();
  for (const f of robotoFaces) for (const cp of parseCodepoints(f)) robotoSet.add(cp);
  const cjkSet = new Set();
  for (const f of cjkFaces) for (const cp of parseCodepoints(f)) cjkSet.add(cp);

  const emojiPresRe = /\p{Emoji_Presentation}/u;
  for (const cp of robotoSet) {
    assert.ok(!cjkSet.has(cp), `codepoint U+${cp.toString(16)} overlaps between roboto-vf and noto-sans-sc-vf`);
    assert.ok(cp < 0x1F000 && !emojiPresRe.test(String.fromCodePoint(cp)), `emoji U+${cp.toString(16)} leaked into roboto-vf`);
  }
  for (const cp of cjkSet) {
    assert.ok(cp < 0x1F000 && !emojiPresRe.test(String.fromCodePoint(cp)), `emoji U+${cp.toString(16)} leaked into noto-sans-sc-vf`);
  }

  const root = fileURLToPath(new URL('../resources/template/', import.meta.url));
  const templates = fs.readdirSync(root).filter(f => f.endsWith('.html'));
  assert.equal(templates.length, 12, 'expected 12 HTML templates');
  for (const file of templates) {
    const content = fs.readFileSync(path.join(root, file), 'utf8');
    const bodyMatch = content.match(/\bbody\s*\{([^}]*)\}/);
    assert.ok(bodyMatch, `${file} should have a body CSS rule`);
    assert.ok(!/\bfont-family\s*:/.test(bodyMatch[1]), `${file} body rule should not override font-family`);
  }
});

test('relation graph commands parse mode, range and member limit', () => {
  const now = 1797000000;
  const personal = parseRelationGraphArgs('#关系图', now);
  assert.equal(personal.mode, 'focus');
  assert.equal(personal.range, '全部数据');
  assert.equal(personal.start, 0);
  assert.equal(personal.end, now + 1);
  assert.equal(personal.members, null);
  assert.equal(parseRelationGraphArgs('#关系网 20', now).members, 20);
  assert.equal(parseRelationGraphArgs('#关系图 30天 24', now).members, 24);
  assert.equal(parseRelationGraphArgs('#关系图 90天', now).range, '90天');
  assert.equal(parseRelationGraphArgs('#群关系图', now).mode, 'group');
  assert.equal(parseRelationGraphArgs('#群关系网 全部', now).mode, 'group');
  assert.throws(() => parseRelationGraphArgs('#关系图 2', now), /3 到 50/);
  assert.throws(() => parseRelationGraphArgs('#关系图 51', now), /3 到 50/);
  assert.throws(() => parseRelationGraphArgs('#群关系图 昨天', now), /用法/);
});

test('graph builders report the data time range of displayed edges', () => {
  const store = {
    mentionEdges: () => [
      { user_id: 1, target_id: 2, kind: 'at', n: 5, min_at: 1000, max_at: 1500 },
      { user_id: 2, target_id: 1, kind: 'reply', n: 3, min_at: 1200, max_at: 2000 },
      { user_id: 3, target_id: 9, kind: 'at', n: 1, min_at: 50, max_at: 60 }
    ],
    memberNames: () => new Map([[1, '甲'], [2, '乙'], [3, '丙'], [9, '丁']])
  };
  const group = buildRelationGraph(store, 21, 0, 9999999999, { limit: 2 });
  assert.equal(group.dataFrom, 1000);
  assert.equal(group.dataTo, 2000);
  const focus = buildFocusGraph(store, 21, 0, 9999999999, { focus: 1, limit: 5 });
  assert.equal(focus.dataFrom, 1000);
  assert.equal(focus.dataTo, 2000);
});

const relationStore = () => ({
  mentionEdges: () => [
    { user_id: 1, target_id: 2, kind: 'at', n: 5 },
    { user_id: 2, target_id: 1, kind: 'reply', n: 3 },
    { user_id: 1, target_id: 3, kind: 'at', n: 2 },
    { user_id: 3, target_id: 1, kind: 'at', n: 1 }
  ],
  memberNames: () => new Map([[1, '甲'], [2, '乙'], [3, '丙']])
});

test('relation board aggregates targets, senders, mutual pairs and personal view', () => {
  const board = buildRelationBoard(relationStore(), 21, 0, 1797000000);
  assert.equal(board.total, 11);
  assert.equal(board.people, 3);
  assert.deepEqual(board.kinds, { at: 8, reply: 3 });
  assert.deepEqual(board.topTargets.map(item => [item.id, item.n]), [[2, 5], [1, 4], [3, 2]]);
  assert.deepEqual(board.topSenders.map(item => [item.id, item.n]), [[1, 7], [2, 3], [3, 1]]);
  assert.deepEqual(board.topEdges[0], { from: 1, to: 2, fromName: '甲', toName: '乙', n: 5 });
  assert.deepEqual(board.mutual.map(item => [item.a, item.b, item.n]), [[1, 2, 8], [1, 3, 3]]);
  const mine = buildRelationBoard(relationStore(), 21, 0, 1797000000, { me: 1 }).mine;
  assert.deepEqual(mine.received.map(item => [item.id, item.n]), [[2, 3], [3, 1]]);
  assert.deepEqual(mine.sent.map(item => [item.id, item.n]), [[2, 5], [3, 2]]);
  assert.deepEqual(mine.mutual.map(item => [item.id, item.mine, item.theirs]), [[2, 5, 3], [3, 2, 1]]);
});

test('relation graph selects top members and keeps directed edges', () => {
  const graph = buildRelationGraph(relationStore(), 21, 0, 1797000000, { limit: 20 });
  assert.equal(graph.nodes.length, 3);
  assert.deepEqual(graph.nodes.map(node => [node.id, node.index, node.in, node.out, node.total]),
    [[1, 1, 4, 7, 11], [2, 2, 5, 3, 8], [3, 3, 2, 1, 3]]);
  assert.deepEqual(graph.lines.map(line => [line.from, line.to, line.n]),
    [[1, 2, 5], [2, 1, 3], [1, 3, 2], [3, 1, 1]]);
  assert.equal(graph.total, 11);
  assert.equal(graph.people, 3);
  assert.deepEqual(graph.kinds, { at: 8, reply: 3 });
  assert.deepEqual(graph.mutual.map(item => [item.a, item.b, item.n]), [[1, 2, 8], [1, 3, 3]]);
  const floored = buildRelationGraph(relationStore(), 21, 0, 1797000000, { limit: 2 });
  assert.equal(floored.nodes.length, 3, 'graph keeps at least 3 nodes so the ring can render');
});

test('focus graph centers the target and keeps relations between selected members', () => {
  const store = {
    mentionEdges: () => [
      { user_id: 1, target_id: 2, kind: 'at', n: 5 },
      { user_id: 2, target_id: 1, kind: 'reply', n: 3 },
      { user_id: 1, target_id: 3, kind: 'at', n: 2 },
      { user_id: 2, target_id: 3, kind: 'at', n: 4 },
      { user_id: 4, target_id: 1, kind: 'at', n: 1 }
    ],
    memberNames: () => new Map([[1, '我'], [2, '乙'], [3, '丙'], [4, '丁']])
  };
  const graph = buildFocusGraph(store, 21, 0, 1797000000, { focus: 1, limit: 2 });
  assert.equal(graph.focusId, 1);
  assert.equal(graph.focusName, '我');
  assert.deepEqual(graph.nodes.map(node => [node.id, node.focus, node.index]), [[1, 1, 1], [2, 0, 2], [3, 0, 3]]);
  assert.deepEqual(graph.lines.map(line => [line.from, line.to, line.n]), [[1, 2, 5], [2, 3, 4], [2, 1, 3], [1, 3, 2]]);
  assert.deepEqual(graph.kinds, { at: 11, reply: 3 });
  assert.deepEqual(graph.mutual.map(item => [item.a, item.b, item.n]), [[1, 2, 8]]);
  const sparse = buildFocusGraph(store, 21, 0, 1797000000, { focus: 4, limit: 2 });
  assert.deepEqual(sparse.nodes.map(node => [node.id, node.focus]), [[4, 1], [1, 0]]);
  assert.deepEqual(sparse.lines.map(line => [line.from, line.to, line.n]), [[4, 1, 1]]);
});

test('multi-target focus graph spreads targets and keeps their combined relations', () => {
  const store = {
    mentionEdges: () => [
      { user_id: 1, target_id: 2, kind: 'at', n: 5 },
      { user_id: 2, target_id: 1, kind: 'reply', n: 3 },
      { user_id: 1, target_id: 3, kind: 'at', n: 2 },
      { user_id: 2, target_id: 3, kind: 'at', n: 4 },
      { user_id: 4, target_id: 1, kind: 'at', n: 1 }
    ],
    memberNames: () => new Map([[1, '甲'], [2, '乙'], [3, '丙'], [4, '丁']])
  };
  const graph = buildFocusGraph(store, 21, 0, 1797000000, { focuses: [1, 2], limit: 2 });
  assert.deepEqual(graph.focusIds, [1, 2]);
  assert.deepEqual(graph.nodes.map(node => [node.id, node.focus]), [[1, 1], [2, 1], [3, 0], [4, 0]]);
  assert.deepEqual(graph.lines.map(line => [line.from, line.to, line.n]),
    [[1, 2, 5], [2, 3, 4], [2, 1, 3], [1, 3, 2], [4, 1, 1]]);
  assert.equal(graph.myTotal, 7);
  assert.deepEqual(graph.myKinds, { at: 7, reply: 0 });
  assert.equal(graph.people, 4);
});

test('head file names parse to member avatar locations', () => {
  assert.deepEqual(parseHeadFileName('10086_1768581035000.jpg'), { uid: '10086', headtime: 1768581035000 });
  assert.deepEqual(parseHeadFileName('987_10086_1768581035000.jpg'), { uid: '10086', headtime: 1768581035000 });
  assert.equal(parseHeadFileName('10086.jpg'), null);
  assert.equal(parseHeadFileName('readme.txt'), null);
});

test('member avatars resolve the latest head, extract theme and embed data urls', async t => {
  const sharp = (await import('sharp')).default;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-avatar-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const image = await sharp({ create: { width: 12, height: 12, channels: 3, background: { r: 62, g: 111, b: 157 } } })
    .jpeg().toBuffer();
  fs.writeFileSync(path.join(dir, '7_1000.jpg'), image);
  fs.writeFileSync(path.join(dir, '7_2000.jpg'), image);
  fs.writeFileSync(path.join(dir, '8_1000.jpg'), image);
  const index = await buildHeadIndex(dir);
  assert.equal(index.get('7').headtime, 2000);
  const out = await attachMemberAvatars([
    { id: 7, name: '甲' }, { id: 8, name: '乙' }, { id: 9, name: '丙' }
  ], { directory: dir, concurrency: 2 });
  assert.match(out[0].avatar, /^data:image\/jpeg;base64,/);
  assert.match(out[0].accentColor, /^#[0-9a-f]{6}$/i);
  assert.match(out[1].avatar, /^data:image\/jpeg;base64,/);
  assert.ok(!out[2].avatar, 'members without a head file fall back to the initial-circle avatar');
});

test('mutual pairs inherit avatars and colors for the CP board', () => {
  const mutual = [
    { a: 1, b: 2, aName: '甲', bName: '乙', nA: 2, nB: 1, n: 3 },
    { a: 1, b: 9, aName: '甲', bName: '丙', nA: 1, nB: 1, n: 2 }
  ];
  const avatars = new Map([
    [1, { avatar: 'data:a', accentColor: '#111111' }],
    [2, { avatar: 'data:b', accentColor: '#222222' }]
  ]);
  const out = withMutualAvatars(mutual, avatars);
  assert.deepEqual([out[0].aAvatar, out[0].aColor, out[0].bAvatar, out[0].bColor],
    ['data:a', '#111111', 'data:b', '#222222']);
  assert.deepEqual([out[1].bAvatar, out[1].bColor], ['', '']);
});

test('store exposes mention edges and member names for relation views', { skip: !Driver }, async t => {
  const opts = options(t);
  __setFulltextEnabledForTests(false);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now() / 1000);
  const make = (id, uid, at, message, name) => normalizeGroupMessage({ message_type: 'group', self_id: '99',
    group_id: 21, user_id: uid, message_id: id, message_seq: id, time: at, message,
    sender: { card: name, nickname: name } }, opts.config, allowed);
  try {
    await recorder.start();
    recorder.store.write([
      make(601, 7, now - 500, [{ type: 'text', text: 'x' }], '甲'),
      make(602, 8, now - 400, [{ type: 'at', qq: '7' }], '乙'),
      make(603, 7, now - 300, [{ type: 'at', qq: '8' }, { type: 'at', qq: '8' }], '甲')
    ], opts.config);
    const edges = recorder.store.mentionEdges(21, now - 1000, now + 1)
      .map(row => [row.user_id, row.target_id, row.kind, row.n]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    assert.deepEqual(edges, [[7, 8, 'at', 2], [8, 7, 'at', 1]]);
    const names = recorder.store.memberNames(21);
    assert.deepEqual([...names.keys()].sort((a, b) => a - b), [7, 8]);
    assert.equal(names.get(7), '甲');
    const board = buildRelationBoard(recorder.store, 21, now - 1000, now + 1);
    assert.equal(board.total, 3);
    assert.deepEqual(board.mutual.map(item => [item.a, item.b, item.n]), [[7, 8, 3]]);
  } finally {
    __setFulltextEnabledForTests(true);
    recorder.close();
  }
});

test('v1 migration preserves metrics; opt-in text, recall, limits and worker read', { skip: !Driver }, async t => {
  const opts = options(t);
  const old = new Driver(opts.filename);
  old.exec(initialSchema + '; PRAGMA user_version=1');
  old.prepare('INSERT INTO users VALUES (?,?,?,?)').run(71, '原有成员', 1, 1);
  old.close();
  Object.assign(opts.config, { messageStatsRetainText: true, messageStatsTextGroups: [21],
    messageStatsTextRetentionDays: 90, messageStatsTextPerUser: 2 });
  const recorder = new MessageRecorder(opts);
  await recorder.start();
  const db = new Driver(opts.filename, { readOnly: true });
  const now = Math.floor(Date.now() / 1000);
  const send = (id, fields = {}) => recorder.record(event({ time: now, message_id: id, ...fields }));
  const count = () => db.prepare('SELECT COUNT(*) n FROM message_texts').get().n;
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='message_mentions'").get());
    assert.equal(db.prepare('SELECT latest_nickname FROM users WHERE user_id=71').get().latest_nickname, '原有成员');
    send(1); recorder.recall({ group_id: 21, message_id: 1 });
    send(null); send(2, { group_id: 22 }); send(3);
    send(4, { message: [{ type: 'text', text: ' 甲\n' }, { type: 'image', url: 'secret' }, { type: 'text', text: '乙 ' }] });
    recorder.flush();
    assert.equal(count(), 2);
    assert.equal(db.prepare('SELECT text FROM message_texts ORDER BY message_row_id DESC LIMIT 1').get().text, ' 甲\n乙 ');
    send(5); send(5); recorder.flush();
    assert.equal(count(), 2);
    send(6); __setFulltextEnabledForTests(false); recorder.flush();
    assert.equal(count(), 2);
    opts.config.messageStatsEnabled = false;
    recorder.recall({ group_id: 21, message_id: 5 });
    assert.equal(count(), 1);
    const query = parseQuery({ msg: '#发言统计 类型=文字', group_id: 21, user_id: 7 }, opts.config, now);
    const summary = await readStats(opts.filename, query);
    assert.equal(summary.total, 6);
    assert.equal(summary.images, 1);
    assert.equal(Object.values(summary.months)[0], 6);
    assert.equal(Object.values(summary.dates)[0], 6);
    assert.equal(summary.hours.reduce((a,b) => a+b), 6);
    recorder.store.pruneText(now + 91 * 86400, opts.config);
    assert.equal(count(), 0);
    Object.assign(opts.config, { messageStatsEnabled: true }); __setFulltextEnabledForTests(true);
    send(7); send(8); recorder.flush();
    opts.config.messageStatsTextPerUser = 1;
    recorder.store.pruneText(now, opts.config);
    assert.equal(count(), 1);
    recorder.store.prune(now + 1);
    assert.equal(count(), 0);
  } finally { db.close(); recorder.close(); }
});

test('overview permissions, private delivery and Shanghai month boundaries', () => {
  const own = { msg: '#发言统计 上月', group_id: 21, user_id: 7, sender: { role: 'admin' } };
  const admin = { messageStatsOthersDetail: 'admin' };
  const atMidnight = Date.parse('2026-11-30T16:00:00Z') / 1000;
  const q = parseQuery(own, admin, atMidnight);
  assert.equal(q.start, Date.parse('2026-10-31T16:00:00Z') / 1000);
  assert.equal(q.end, atMidnight);
  assert.equal(q.privateReply, false);
  assert.equal(parseQuery({ ...own, at: 8 }, admin).privateReply, true);
  assert.throws(() => parseQuery({ ...own, msg: '#kh发言 群号=22 群' }, admin), /主人/);
  assert.throws(() => parseQuery({ ...own, at: 8, isMaster: true }, { messageStatsOthersDetail: 'off' }), /权限/);
  assert.throws(() => parseQuery({ ...own, at: 8, sender: {} }, admin), /权限/);
  assert.throws(() => parseQuery({ ...own, msg: '#发言统计 0天' }, admin), /范围/);
  assert.throws(() => parseQuery({ ...own, at: 'all' }, admin), /@全体/);
  const privateQuery = { msg: '#发言统计 群号=22 群', user_id: 7 };
  assert.throws(() => parseQuery(privateQuery, admin), /主人/);
  assert.equal(parseQuery({ ...privateQuery, isMaster: true }, admin).privateReply, true);
});

test('history resumes after failure, deduplicates overlap, fills existing metrics and respects recalls', {skip:!Driver}, async t => {
  const opts = options(t);
  Object.assign(opts.config,{messageStatsRetainText:true,messageStatsTextGroups:[],messageStatsTextRetentionDays:90,messageStatsTextPerUser:2000});
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const item = n => event({message_id:n,message_seq: n === 5 ? -370 : n === 6 ? -882 : 790,real_seq:String(n),time:now});
  const group = {getChatHistory:async seq => {
    if (!seq) return [item(5),item(6)];
    throw Error('disconnected');
  }};
  try {
    await recorder.start();
    recorder.store.write([],opts.config,{key:[21,'99','text:7'],lower:now-7*86400,upper:now,seq:'21046350',done:false});
    __setFulltextEnabledForTests(false);
    recorder.record(item(6)); recorder.flush();
    recorder.recall({group_id:21,message_id:5});
    __setFulltextEnabledForTests(true);
    await assert.rejects(backfillGroup(recorder,group,21,99,7,async()=>{}),/disconnected/);
    assert.equal(recorder.store.historyProgress(21,'99','text:7').seq,'v2:-370:5');
    group.getChatHistory=async () => [item(6),item(5)];
    await assert.rejects(backfillGroup(recorder,group,21,99,7,async()=>{}),/没有更早/);
    assert.equal(recorder.store.historyProgress(21,'99','text:7').seq,'v2:-370:5');
    group.getChatHistory=async seq => { assert.equal(seq,-370); return [item(5),item(1)]; };
    await backfillGroup(recorder,group,21,99,7,async()=>{});
    const db=new Driver(opts.filename,{readOnly:true});
    try {
      assert.equal(db.prepare('select count(*) n from messages').get().n,3);
      assert.equal(db.prepare('select count(*) n from message_texts').get().n,2);
      assert.equal(recorder.store.historyProgress(21,'99','text:7'),undefined);
      const resume=recorder.store.observeGroup(21,true,now);
      opts.config.messageStatsBackfill='on';
      group.getChatHistory=async()=>[item(1)];
      assert.equal(await backfillGroup(recorder,group,21,99,7,async()=>{},{kind:-2,resume,page:1}),true);
      assert.equal(recorder.store.historyProgress(21,'99',-3).seq,null);
      recorder.store.observeGroup(21,false,now);
      assert.equal(recorder.store.historyProgress(21,'99',-3),undefined);
      assert.equal(recorder.store.observeGroup(21,true,now+100),now+100);
    } finally { db.close(); }
  } finally { recorder.close(); }
});

test('backfill skips individual bad history items and advances past them', {skip:!Driver}, async t => {
  const opts = options(t);
  __setFulltextEnabledForTests(false);
  opts.config.messageStatsBackfill = 'on';
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const valid = (id, order) => ({ message_id: id, message_seq: id, real_seq: String(order), time: now, user_id: 7 });
  const group = { getChatHistory: async () => [
    valid(1, 10),
    { message_id: 2, message_seq: 2, real_seq: 'bad', time: now },
    { message_id: 3, message_seq: 3, real_seq: '9', time: 'bad' },
    valid(4, 8)
  ] };
  try {
    await recorder.start();
    const done = await backfillGroup(recorder, group, 21, '99', 7, async()=>{},
      { kind: -2, resume: 0, since: now - 7 * 86400, page: 1 });
    assert.equal(done, false);
    assert.equal(recorder.store.historyProgress(21, '99', -2).seq, 'v2:4:8');
    const db = new Driver(opts.filename, { readOnly: true });
    try { assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n, 2); }
    finally { db.close(); }
  } finally { recorder.close(); }
});

test('backfill resets a deleted anchor and continues from the latest page', {skip:!Driver}, async t => {
  const opts = options(t);
  __setFulltextEnabledForTests(false);
  opts.config.messageStatsBackfill = 'on';
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const item = id => ({ message_id: id, message_seq: id, real_seq: String(id), time: now, user_id: 7 });
  const calls = [];
  const group = { getChatHistory: async seq => {
    calls.push(seq);
    if (seq === 1338257071) throw new Error('消息1338257071不存在');
    if (seq === undefined) return [item(20), item(19)];
    return [];
  } };
  try {
    await recorder.start();
    recorder.store.write([], opts.config, { key: [21, '99', -2], lower: now - 7 * 86400, upper: now,
      seq: 'v2:1338257071:45822', done: false, automatic: true });
    const done = await backfillGroup(recorder, group, 21, '99', 7, async()=>{},
      { kind: -2, resume: 0, since: now - 7 * 86400, page: 1 });
    assert.equal(done, false);
    assert.ok(calls.includes(1338257071));
    assert.ok(calls.includes(undefined));
    assert.equal(recorder.store.historyProgress(21, '99', -2).seq, 'v2:19:19');
  } finally { recorder.close(); }
});

test('backfill keeps the checkpoint when a page has no usable anchor', {skip:!Driver}, async t => {
  const opts = options(t);
  __setFulltextEnabledForTests(false);
  opts.config.messageStatsBackfill = 'on';
  const recorder = new MessageRecorder(opts);
  const group = { getChatHistory: async () => [
    { message_id: 1, message_seq: 0, real_seq: '1', time: Math.floor(Date.now()/1000) }
  ] };
  try {
    await recorder.start();
    await assert.rejects(backfillGroup(recorder, group, 21, '99', 7, async()=>{},
      { kind: -2, resume: 0, since: Math.floor(Date.now()/1000) - 7 * 86400, page: 1 }), /分页锚点/);
    assert.equal(recorder.store.historyProgress(21, '99', -2), undefined);
  } finally { recorder.close(); }
});

test('worker reads heatmap and ranks, exports scoped rows and backs up committed WAL data', { skip: !Driver }, async t => {
  const opts = options(t);
  const dest = fs.mkdtempSync(path.join(os.tmpdir(),'kh-artifact-test-'));
  t.after(() => fs.rmSync(dest,{recursive:true,force:true}));
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  try {
    await recorder.start();
    recorder.record(event({ time:now }));
    recorder.record(event({ time:now, user_id:9, message_id:13 }));
    recorder.flush();
    const request = { groupId:21,userId:null,start:now-10,end:now+1 };
    const heat = await readStats(opts.filename,{...request,view:'heatmap'});
    assert.equal(Object.values(heat.bands).flat().reduce((a,b)=>a+b,0),2);
    const rank = await readStats(opts.filename,{...request,view:'ranking'});
    assert.deepEqual(rank.ranking.map(row=>row.user_id),[7,9]);
    for (const format of ['csv','json']) {
      const { file } = await readStats(opts.filename,{...request,userId:7,kind:'export',directory:dest,format});
      const contents = fs.readFileSync(file,'utf8');
      if(format==='json') assert.equal(JSON.parse(contents).length,1);
      else assert.equal(contents.trim().split('\n').length,2);
    }
    const snap = await readStats(opts.filename, { kind: 'snapshot', directory: dest });
    const snapDb = new Driver(snap.file, { readOnly: true });
    try { assert.equal(snapDb.prepare('SELECT count(*) n FROM messages').get().n, 2); }
    finally { snapDb.close(); }
    if (process.platform !== 'win32') {
      const headsDir=path.join(dest,'heads');
      fs.mkdirSync(headsDir);
      fs.writeFileSync(path.join(headsDir,'sample.jpg'),'fixture');
      const configFile=path.join(dest,'config.yaml');
      fs.writeFileSync(configFile,'{}');
      const {file} = await readStats(opts.filename,{kind:'backup',headsDir,configFile,directory:dest});
      const unpack=fs.mkdtempSync(path.join(dest,'check-'));
      const {execFileSync}=await import('node:child_process');
      execFileSync('tar',['-xzf',file,'-C',unpack]);
      const snapshot=new Driver(path.join(unpack,'message-stats.sqlite'),{readOnly:true});
      try { assert.equal(snapshot.prepare('SELECT count(*) n FROM messages').get().n,2); }
      finally { snapshot.close(); }
      assert.equal(fs.readFileSync(path.join(unpack,'heads','sample.jpg'),'utf8'),'fixture');
      assert.equal(fs.readFileSync(path.join(unpack,'config','config.yaml'),'utf8'),'{}');
    }
  } finally { recorder.close(); }
});

test('automatic backfill stays in one group and scans continuously', {skip:!Driver}, async t => {
  const opts=options(t);
  __setFulltextEnabledForTests(false);
  opts.config.messageStatsBackfill='on';
  opts.config.messageStatsBackfillDays=7;
  const recorder=new MessageRecorder(opts);
  const bot=new EventEmitter();
  bot.gl=new Map([[21,{bot_id:99}]]);
  let calls=0;
  const now=Math.floor(Date.now()/1000);
  bot.pickGroup=()=>({getChatHistory:async()=>{
    calls++;
    if (calls === 1) return [{message_id:101,message_seq:101,real_seq:'99',time:now-100,user_id:7}];
    return [];
  }});
  await recorder.start();
  if (typeof t.mock?.timers?.enable !== 'function') { t.skip('MockTimers unavailable'); return; }
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  let finished;
  recorder.info=msg=>{ if (msg.includes('本轮结束')) finished?.(); };
  const stop=scheduleBackfill(bot,recorder,async()=>{});
  try {
    t.mock.timers.tick(119999);
    assert.equal(calls,0);
    let end=new Promise(resolve=>{finished=resolve;});
    t.mock.timers.tick(1);
    await end;
    assert.equal(calls,2);
    assert.ok(recorder.store.coverage(21,'metrics').length > 0);
    end=new Promise(resolve=>{finished=resolve;});
    t.mock.timers.tick(1800000);
    await end;
    assert.equal(calls,2);
  } finally {stop();t.mock.timers.reset();recorder.close();}
});

test('backfillCoverage closes multiple recent empty gaps with one latest page', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  let calls = 0;
  const group = { getChatHistory: async () => {
    calls++;
    return [{ message_id: 401, message_seq: 401, real_seq: '401', time: now - 5000, user_id: 7 }];
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 86400, now - 3000);
    recorder.store.addCoverage(21, 'metrics', now - 2500, now - 2000);
    recorder.store.addCoverage(21, 'metrics', now - 1500, now);
    const result = await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now });
    assert.doesNotMatch(result, /仍有未覆盖区间/);
    assert.equal(calls, 1);
    assert.deepEqual(recorder.store.coverage(21, 'metrics').map(row => ({ ...row })), [{ from_at: now - 86400, to_at: now }]);
  } finally { recorder.close(); }
});

test('backfillCoverage shares one page across multiple gaps with messages', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  let calls = 0;
  const group = { getChatHistory: async () => {
    calls++;
    return [
      { message_id: 501, message_seq: 501, real_seq: '501', time: now - 25000, user_id: 7 },
      { message_id: 502, message_seq: 502, real_seq: '502', time: now - 14000, user_id: 7 },
      { message_id: 503, message_seq: 503, real_seq: '503', time: now - 4000, user_id: 7 },
      { message_id: 504, message_seq: 504, real_seq: '504', time: now - 100, user_id: 8 }
    ];
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 86400, now - 20000);
    recorder.store.addCoverage(21, 'metrics', now - 20000, now - 15000);
    recorder.store.addCoverage(21, 'metrics', now - 13000, now - 5000);
    recorder.store.addCoverage(21, 'metrics', now - 3000, now);
    const result = await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now });
    assert.match(result, /目标范围已补齐/);
    assert.equal(calls, 1, 'two gaps covered by one latest page should only fetch once');
    assert.equal(recorder.store.coverage(21, 'metrics').length, 1);
    const db = new Driver(opts.filename, { readOnly: true });
    try { assert.equal(db.prepare('SELECT COUNT(*) n FROM messages WHERE group_id=21').get().n, 2); }
    finally { db.close(); }
  } finally { recorder.close(); }
});

test('backfillCoverage supports SnowLuma message_id anchors', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const historyCalls = [];
  const group = {
    group_id: 21,
    bot: {
      adapter: { id: 'QQ', name: 'OneBotv11', parseMsg: m => m },
      sendApi: async (action, params) => {
        if (action === 'get_version_info') return { app_name: 'SnowLuma' };
        if (action === 'get_group_msg_history') {
          historyCalls.push(params);
          if (!params.message_id) return { data: { messages: [
            { message_id: 900, message_seq: 100, real_seq: '100', time: now - 500, user_id: 7 },
            { message_id: 899, message_seq: 99, real_seq: '99', time: now - 1000, user_id: 7 }
          ] } };
          if (Number(params.message_id) === 899) return { data: { messages: [
            { message_id: 898, message_seq: 90, real_seq: '90', time: now - 4500, user_id: 7 },
            { message_id: 897, message_seq: 89, real_seq: '89', time: now - 6000, user_id: 7 }
          ] } };
          return { data: { messages: [] } };
        }
        throw new Error('unexpected action ' + action);
      }
    },
    getChatHistory: async () => { throw new Error('standard path should not be used'); }
  };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 86400, now - 5000);
    recorder.store.addCoverage(21, 'metrics', now - 4000, now);
    const result = await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now });
    assert.match(result, /目标范围已补齐/);
    assert.equal(historyCalls.length, 2);
    assert.equal(historyCalls[0].message_id, 0);
    assert.equal(Number(historyCalls[1].message_id), 899, 'SnowLuma anchor should use the mapped message_id, not message_seq');
    const db = new Driver(opts.filename, { readOnly: true });
    try { assert.equal(db.prepare('SELECT COUNT(*) n FROM messages WHERE group_id=21').get().n, 1); }
    finally { db.close(); }
  } finally { recorder.close(); }
});

test('auto backfill queue persists order across store reopen', { skip: !Driver }, t => {
  const opts = options(t);
  const first = openStore(Driver, opts.filename);
  try {
    first.saveAutoQueue([21, 22, 23]);
  } finally { first.close(); }
  const second = openStore(Driver, opts.filename);
  try {
    assert.deepEqual(second.autoQueue(), [21, 22, 23]);
  } finally { second.close(); }
});

test('rollups catch up pre-existing rows, survive expiry and deduplicate re-imports', {skip:!Driver},async t=>{
  const opts=options(t);
  const recorder=new MessageRecorder(opts);
  const now=Math.floor(Date.now()/1000);
  const send=()=>recorder.record(event({time:now,message_id:12}));
  try {
    await recorder.start();
    send();recorder.flush();
    Object.assign(opts.config,{messageStatsRollup:true,messageStatsHourlyDays:180});
    recorder.store.catchUpRollups(opts.config);
    const trend=()=>readStats(opts.filename,{view:'trend',groupId:21,userId:7,allMonths:true,start:1,end:now+1});
    assert.equal((await trend()).trend[0].n,1);
    recorder.store.prune(now+1);
    send();recorder.flush();
    assert.equal((await trend()).trend[0].n,1);
    recorder.record(event({time:now,message_id:13})); recorder.flush();
    assert.equal((await trend()).trend[0].n,2);
  } finally {recorder.close();}
});

test('database compaction respects deletion ratio, free space and one run per day', {skip:!Driver}, t=>{
  const opts=options(t);
  const store=openStore(Driver,opts.filename);
  try {
    for (let id=0;id<20;id++) store.write([parse(event({message_id:id}))]);
    assert.equal(store.compactAfterCleanup(1,2**32,'2026-11-30').compacted,false);
    assert.equal(store.compactAfterCleanup(5,0,'2026-11-30').compacted,false);
    assert.equal(store.compactAfterCleanup(5,2**32,'2026-11-30').compacted,true);
    assert.equal(store.compactAfterCleanup(5,2**32,'2026-11-30').compacted,false);
  } finally {store.close();}
});

test('gap and deep keep independent checkpoints across a recorder restart', {skip:!Driver},async t=>{
  const opts=options(t);
  __setFulltextEnabledForTests(false);
  opts.config.messageStatsBackfill='on';
  const now=Math.floor(Date.now()/1000);
  let recorder=new MessageRecorder(opts);
  const page=async(kind,expected,id)=>{
    const group={getChatHistory:async seq=>{
      assert.equal(seq,expected);
      return [event({message_id:id,message_seq:id,real_seq:String(id),time:now})];
    }};
    return backfillGroup(recorder,group,21,'99',7,async()=>{},
      {kind,resume:0,since:now-86400,page:1});
  };
  try {
    await recorder.start();
    assert.equal(await page(-2,undefined,10),false);
    assert.equal(await page(-1,undefined,20),false);
    recorder.close();
    recorder=new MessageRecorder(opts);
    await recorder.start();
    assert.equal(await page(-1,20,19),false);
    assert.equal(await page(-2,10,9),false);
    assert.equal(recorder.store.historyProgress(21,'99',-1).seq,'v2:19:19');
    assert.equal(recorder.store.historyProgress(21,'99',-2).seq,'v2:9:9');
  } finally {recorder.close();}
});

test('unavailable driver leaves host operational and closes without a database', async t => {
  const opts = options(t);
  const recorder = new MessageRecorder({ ...opts, driver: async () => null });
  recorder.record(event());
  await recorder.start();
  assert.equal(recorder.phase, '驱动不可用');
  assert.equal(recorder.queue.length, 0);
  assert.equal(fs.existsSync(opts.filename), false);
  recorder.close();
});

test('historyStatus aggregates backfill state per group', { skip: !Driver }, t => {
  const { filename } = options(t);
  const store = openStore(Driver, filename);
  const page = (gid, days, seq, done) => ({ key: [gid, '99', days], lower: 1, upper: 2, seq, done, automatic: true });
  try {
    store.write([], config(), page(21, -2, 'v2:1:1', false));
    store.write([], config(), page(22, -2, null, true));
    store.write([], config(), page(23, -1, null, true));
    const all = store.historyStatus();
    const byId = new Map(all.groups.map(group => [group.group_id, group]));
    assert.equal(byId.get(21).partial, true);
    assert.equal(byId.get(22).deepDone, true);
    assert.equal(byId.get(23).gapDone, true);
    assert.equal(store.historyStatus(21).groups.length, 1);
  } finally { store.close(); }
});

test('history guard trips cooldown on risk errors and keeps a safe page delay', () => {
  __resetHistoryGuardForTests();
  assert.equal(isRiskError('操作过于频繁，请稍后重试'), true);
  assert.equal(isRiskError('消息不存在'), false);
  const delay = historyDelay();
  assert.ok(delay >= 60000 && delay <= 65000);
  trip('测试风控');
  assert.equal(snapshot().cooling, true);
  assert.throws(() => ensureRequest(21), err => err.code === 'BACKFILL_COOLDOWN');
  __resetHistoryGuardForTests();
});

test('coverage intervals merge and subtract the user timeline correctly', () => {
  assert.deepEqual(gapsFor(80, 110, [{ from_at: 99, to_at: 100 }, { from_at: 100, to_at: 110 }]), [{ from: 80, to: 99 }]);
  assert.deepEqual(gapsFor(50, 150, [
    { from_at: 80, to_at: 110 }, { from_at: 120, to_at: 130 }, { from_at: 140, to_at: 150 }
  ]), [{ from: 50, to: 80 }, { from: 110, to: 120 }, { from: 130, to: 140 }]);
  assert.deepEqual(mergeIntervals([{ from: 0, to: 10 }, { from: 10, to: 20 }, { from: 5, to: 15 }]), [{ from: 0, to: 20 }]);
});

test('store merges coverage and converts closed live sessions', { skip: !Driver }, t => {
  const { filename } = options(t);
  const store = openStore(Driver, filename);
  try {
    store.addCoverage(21, 'metrics', 0, 10);
    store.addCoverage(21, 'metrics', 10, 20);
    assert.deepEqual(store.coverage(21, 'metrics').map(row => ({ ...row })), [{ from_at: 0, to_at: 20 }]);
    store.openLive(21, 'text', '99', 30);
    store.heartbeatLive(21, 'text', '99', 40);
    const live = store.liveSessions();
    assert.equal(live.length, 1);
    store.closeLive(live[0], 40);
    assert.deepEqual(store.coverage(21, 'text').map(row => ({ ...row })), [{ from_at: 30, to_at: 40 }]);
    assert.equal(store.liveSessions().length, 0);
  } finally { store.close(); }
});

test('backfillCoverage returns immediately when the target is already covered', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  let calls = 0;
  const group = { getChatHistory: async () => { calls++; return []; } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 86400, now);
    const result = await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now });
    assert.match(result, /全部覆盖/);
    assert.equal(calls, 0);
  } finally { recorder.close(); }
});


test('backfillCoverage marks a recent empty live gap covered when history page is older', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  let calls = 0;
  const group = { getChatHistory: async () => {
    calls++;
    return [{ message_id: 301, message_seq: 301, real_seq: '301', time: now - 7200, user_id: 7 }];
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 86400, now - 3600);
    recorder.store.addCoverage(21, 'metrics', now - 3000, now);
    const result = await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now });
    assert.doesNotMatch(result, /仍有未覆盖区间/);
    assert.equal(calls, 1);
    assert.deepEqual(recorder.store.coverage(21, 'metrics').map(row => ({ ...row })), [{ from_at: now - 86400, to_at: now }]);
  } finally { recorder.close(); }
});

test('backfillCoverage keeps an old gap open when history page is newer but outside it', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const group = { getChatHistory: async () => [{ message_id: 311, message_seq: 311, real_seq: '311', time: now - 1000, user_id: 7 }] };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 7200, now);
    const result = await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now });
    assert.match(result, /仍有未覆盖区间/);
    assert.deepEqual(recorder.store.coverage(21, 'metrics').map(row => ({ ...row })), [{ from_at: now - 7200, to_at: now }]);
  } finally { recorder.close(); }
});
test('backfillCoverage resumes from gap_scan after a page budget stop', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const calls = [];
  const group = { getChatHistory: async seq => {
    calls.push(seq ?? null);
    if (seq == null) return [{ message_id: 101, message_seq: 101, real_seq: '101', time: now - 400, user_id: 7 }];
    if (seq === 101) return [{ message_id: 99, message_seq: 99, real_seq: '99', time: now - 100000, user_id: 7 },
      { message_id: 98, message_seq: 98, real_seq: '98', time: now - 50000, user_id: 7 }];
    return [{ message_id: 199, message_seq: 199, real_seq: '199', time: now - 100000, user_id: 7, message: [{ type: 'text', text: ' older' }] },
      { message_id: 198, message_seq: 198, real_seq: '198', time: now - 50000, user_id: 7, message: [{ type: 'text', text: ' inside' }] }];
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 3600, now);
    await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { maxPages: 1, now });
    assert.deepEqual(calls, [null]);
    assert.equal(recorder.store.gapScan(21, now - 3600).anchor_seq, 101);
    await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { maxPages: 1, now });
    assert.deepEqual(calls, [null, 101]);
    assert.equal(recorder.store.gapScan(21, now - 3600), null);
    assert.deepEqual(recorder.store.coverage(21, 'metrics').map(row => ({ ...row })), [{ from_at: now - 86400, to_at: now }]);
  } finally { recorder.close(); }
});

test('backfillCoverage resumes from the warm gap cursor when the global cursor is stale', { skip: !Driver }, async t => {
  const opts = options(t);
  opts.config.messageStatsRetainText = false;
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const calls = [];
  const anchorRow = (seq, time) => normalizeGroupMessage({ message_type: 'group', self_id: '99', group_id: 21,
    user_id: 7, message_id: seq, message_seq: seq, time, message: [{ type: 'text', text: 'anchor' }] }, opts.config, allowed);
  const group = { getChatHistory: async seq => {
    calls.push(seq ?? null);
    if (seq === 901) throw new Error('消息901不存在');
    if (seq === 701) return [
      { message_id: 601, message_seq: 601, real_seq: '601', time: now - 50000, user_id: 7, message: [{ type: 'text', text: ' inside' }] },
      { message_id: 600, message_seq: 600, real_seq: '600', time: now - 90000, user_id: 7, message: [{ type: 'text', text: ' older' }] }
    ];
    throw new Error('unexpected anchor ' + seq);
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 3600, now);
    recorder.store.write([anchorRow(901, now - 3500), anchorRow(701, now - 3300)], opts.config);
    recorder.store.saveGapScan(21, 0, 901);
    recorder.store.saveGapScan(21, now - 3600, 701);
    const result = await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now });
    assert.deepEqual(calls, [901, 701]);
    assert.ok(!calls.includes(null), 'must not fall back to the latest page');
    assert.match(result, /目标范围已补齐/);
    assert.deepEqual(recorder.store.coverage(21, 'metrics').map(row => ({ ...row })), [{ from_at: now - 86400, to_at: now }]);
  } finally { recorder.close(); }
});

test('backfillCoverage tries the warm gap cursor once, then recovery anchors in order', { skip: !Driver }, async t => {
  const opts = options(t);
  opts.config.messageStatsRetainText = false;
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const calls = [];
  const anchorRow = (seq, time) => normalizeGroupMessage({ message_type: 'group', self_id: '99', group_id: 21,
    user_id: 7, message_id: seq, message_seq: seq, time, message: [{ type: 'text', text: 'anchor' }] }, opts.config, allowed);
  const group = { getChatHistory: async seq => {
    calls.push(seq ?? null);
    if (seq === 803) return [
      { message_id: 603, message_seq: 603, real_seq: '603', time: now - 50000, user_id: 7, message: [{ type: 'text', text: ' inside' }] },
      { message_id: 602, message_seq: 602, real_seq: '602', time: now - 90000, user_id: 7, message: [{ type: 'text', text: ' older' }] }
    ];
    throw new Error('消息' + seq + '不存在');
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 3600, now);
    recorder.store.write([anchorRow(901, now - 3500), anchorRow(701, now - 3300)], opts.config);
    recorder.store.saveGapScan(21, 0, 901);
    recorder.store.saveGapScan(21, now - 3600, 701);
    recorder.store.saveRecoveryAnchors(21, [801, 802, 803]);
    const result = await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now });
    assert.deepEqual(calls, [901, 701, 801, 802, 803]);
    assert.equal(calls.filter(seq => seq === 701).length, 1, 'warm cursor must not be retried');
    assert.match(result, /目标范围已补齐/);
  } finally { recorder.close(); }
});

test('recovery anchors are tagged to the oldest gap and not overwritten by recent holes', { skip: !Driver }, async t => {
  const opts = options(t);
  opts.config.messageStatsRetainText = false;
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const nearTo = now - 1500, deepTo = now - 5000;
  const page = (seq, time, realSeq) => ({ message_id: seq, message_seq: seq, real_seq: String(realSeq), time, user_id: 7,
    message: [{ type: 'text', text: 'x' }] });
  const group = { getChatHistory: async seq => {
    if (seq == null) return [page(301, now - 100, 900)];
    if (seq === 301) return [page(305, now - 3000, 850)];
    if (seq === 305) return [page(306, now - 4500, 800)];
    if (seq === 306) return [page(307, now - 6000, 750)];
    if (seq === 307) return [page(308, now - 90000, 700)];
    throw new Error('unexpected anchor ' + seq);
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', nearTo, now);
    recorder.store.addCoverage(21, 'metrics', deepTo, nearTo - 2500);
    await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now });
    assert.equal(recorder.store.maintenance('recovery_gap:21'), String(deepTo));
    const recovery = recorder.store.recoveryAnchors(21);
    assert.ok(recovery.includes(308), 'recovery should come from the oldest gap page: ' + recovery.join(','));
    assert.ok(!recovery.includes(301) && !recovery.includes(305), 'recent hole pages must not overwrite recovery');
  } finally { recorder.close(); }
});

function napcatMessage(now) {
  return { message_id: 1, message_seq: 1, real_seq: '1', time: now - 50000, user_id: 7,
    message: [{ type: 'text', data: { text: 'hi' } }] };
}

test('NapCat history paging uses disable_get_url/parse_mult_msg and flattens segments', { skip: !Driver }, async t => {
  const opts = options(t);
  opts.config.messageStatsRetainText = false;
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const calls = [];
  const bot = {
    adapter: { id: 'QQ', name: 'OneBotv11', parseMsg: message => message.map(seg => ({ type: seg.type, ...seg.data })) },
    sendApi: async (action, params) => {
      calls.push({ action, params });
      if (action === 'get_version_info') return { app_name: 'NapCat', app_version: '4.8.0' };
      if (action === 'get_group_msg_history') {
        return { messages: params.count === 1000 ? [napcatMessage(now)] : [] };
      }
      throw new Error('unexpected action ' + action);
    }
  };
  const group = { group_id: 21, bot, getChatHistory: async () => { throw new Error('standard path should not be used'); } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 3600, now);
    await assert.rejects(backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now }), /空页/);
    assert.equal(calls.filter(call => call.action === 'get_version_info').length, 1, 'version probe should be cached');
    const history = calls.filter(call => call.action === 'get_group_msg_history');
    assert.ok(history.length >= 2);
    assert.equal(history[0].params.group_id, 21);
    assert.equal(history[0].params.disable_get_url, true);
    assert.equal(history[0].params.parse_mult_msg, false);
    const db = new Driver(opts.filename, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT text_chars FROM messages WHERE group_id=21').get().text_chars, 2);
    } finally { db.close(); }
  } finally { recorder.close(); }
});

test('non-NapCat protocols keep the standard getChatHistory path', { skip: !Driver }, async t => {
  const opts = options(t);
  opts.config.messageStatsRetainText = false;
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const calls = [];
  const standard = [];
  const bot = {
    adapter: { id: 'QQ', name: 'OneBotv11', parseMsg: message => message },
    sendApi: async (action) => {
      calls.push(action);
      if (action === 'get_version_info') return { app_name: 'LLOneBot' };
      throw new Error('should not call ' + action);
    }
  };
  const group = { group_id: 21, bot, getChatHistory: async (seq, count) => {
    standard.push(count);
    return count === 1000 ? [napcatMessage(now)] : [];
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 3600, now);
    await assert.rejects(backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now }), /空页/);
    assert.ok(standard.length >= 2, 'standard path should be used');
    assert.equal(calls.filter(action => action === 'get_group_msg_history').length, 0);
  } finally { recorder.close(); }
});

test('optimized history failures fall back to the standard path and disable the optimization', { skip: !Driver }, async t => {
  const opts = options(t);
  opts.config.messageStatsRetainText = false;
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const calls = [];
  const standard = [];
  const bot = {
    adapter: { id: 'QQ', name: 'OneBotv11', parseMsg: message => message },
    sendApi: async (action, params) => {
      calls.push({ action, params });
      if (action === 'get_version_info') return { app_name: 'NapCat' };
      if (action === 'get_group_msg_history') throw new Error('unsupported param');
      throw new Error('unexpected action ' + action);
    }
  };
  const group = { group_id: 21, bot, getChatHistory: async (seq, count) => {
    standard.push(count);
    return count === 1000 ? [napcatMessage(now)] : [];
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 3600, now);
    await assert.rejects(backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now }), /空页/);
    assert.ok(standard.length >= 2, 'every page should fall back to the standard path');
    assert.equal(calls.filter(call => call.action === 'get_group_msg_history').length, 1,
      'optimized call should be attempted once then disabled');
  } finally { recorder.close(); }
});

test('backfillCoverage tags a concurrent run as BACKFILL_BUSY', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const group = { getChatHistory: async () => new Promise(() => {}) };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 3000, now);
    const first = backfillCoverage(recorder, group, 21, '99', 1, async()=>{},
      { historyTimeout: 30, historyRetries: 0 });
    await new Promise(resolve => setTimeout(resolve, 5));
    await assert.rejects(backfillCoverage(recorder, group, 21, '99', 1, async()=>{}),
      err => err.code === 'BACKFILL_BUSY');
    await assert.rejects(first, /历史接口超时/);
  } finally { recorder.close(); }
});

test('backfillCoverage times out a hung history request', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const group = { getChatHistory: () => new Promise(() => {}) };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 86400, now - 3600);
    await assert.rejects(backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { historyTimeout: 60, historyRetries: 0, historyFallback: false }),
      /历史接口超时/);
  } finally { recorder.close(); }
});

test('backfillCoverage stops after consecutive history timeouts and cools down', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  let calls = 0;
  const group = { getChatHistory: () => { calls++; return new Promise(() => {}); } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 3600, now);
    await assert.rejects(backfillCoverage(recorder, group, 21, '99', 1, async()=>{},
      { historyTimeout: 30, historyRetries: 0, historyFallback: false, maxTimeouts: 1 }),
    err => err.code === 'BACKFILL_TIMEOUT');
    assert.ok(calls >= 1);
    await assert.rejects(backfillCoverage(recorder, group, 21, '99', 1, async()=>{}),
      err => err.code === 'BACKFILL_COOLDOWN');
  } finally { recorder.close(); }
});

test('backfillCoverage stops when the protocol connection is gone', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  let calls = 0;
  const group = { getChatHistory: async () => { calls++; return []; } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 3600, now);
    await assert.rejects(backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { alive: () => false }),
      err => err.code === 'BACKFILL_OFFLINE');
    assert.equal(calls, 0);
    await assert.rejects(backfillCoverage(recorder, group, 21, '99', 1, async()=>{}),
      err => err.code === 'BACKFILL_COOLDOWN');
  } finally { recorder.close(); }
});

test('backfill history page size grows to 3500 and stops there', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const counts = [];
  const group = { getChatHistory: async (seq, count) => {
    counts.push(count);
    const seqNo = 500 - counts.length;
    return [{ message_id: seqNo, message_seq: seqNo, real_seq: String(10000 - counts.length),
      time: now - counts.length * 1000, user_id: 7 }];
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 3600, now);
    await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { maxPages: 5, now });
    assert.deepEqual(counts, [1000, 2000, 3000, 3500, 3500]);
  } finally { recorder.close(); }
});

test('history floor is confirmed after two rounds and clears stale cursors', { skip: !Driver }, t => {
  const opts = options(t);
  const store = openStore(Driver, opts.filename);
  const now = Math.floor(Date.now()/1000);
  const recorder = { store };
  const candidate = now - 86400 * 120;
  try {
    store.saveGapScan(21, 0, 123);
    store.saveRecoveryAnchors(21, [456]);
    store.setMaintenance('recovery_gap:21', 999);
    let result = noteHistoryFloor(recorder, 21, candidate);
    assert.deepEqual(result, { confirmed: false, hits: 1 });
    assert.equal(store.historyFloor(21), 0);
    result = noteHistoryFloor(recorder, 21, candidate + 60);
    assert.deepEqual(result, { confirmed: true, hits: 2 });
    assert.equal(store.historyFloor(21), candidate);
    assert.equal(store.gapScan(21, 0), null);
    assert.deepEqual(store.recoveryAnchors(21), []);
    assert.equal(store.maintenance('recovery_gap:21'), '');
    assert.equal(store.maintenance('floor_hits:21'), '');
  } finally { store.close(); }
});

test('backfillCoverage marks a history floor candidate when a page returns only its anchor', { skip: !Driver }, async t => {
  const opts = options(t);
  opts.config.messageStatsRetainText = false;
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const group = { getChatHistory: async seq => {
    if (seq == null) return [{ message_id: 601, message_seq: 601, real_seq: '900', time: now - 1000, user_id: 7 }];
    if (seq === 601) return [{ message_id: 600, message_seq: 600, real_seq: '800', time: now - 50000, user_id: 7 }];
    if (seq === 600) return [{ message_id: 600, message_seq: 600, real_seq: '800', time: now - 50000, user_id: 7 }];
    throw new Error('unexpected anchor ' + seq);
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 3600, now);
    await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { now });
    assert.equal(recorder.store.historyFloor(21), 0);
    assert.equal(recorder.store.maintenance('floor_hits:21'), '1');
    assert.equal(recorder.store.maintenance('floor_candidate:21'), String(now - 50000));
  } finally { recorder.close(); }
});

test('backfillCoverage scans only the uncovered tail and records coverage', { skip: !Driver }, async t => {
  const opts = options(t);
  __setFulltextEnabledForTests(false);
  opts.config.messageStatsBackfill = 'manual';
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  let calls = 0;
  const group = { getChatHistory: async () => {
    calls++;
    if (calls === 1) return [
      { message_id: 201, message_seq: 201, real_seq: '201', time: now - 400, user_id: 7, message: [{ type: 'text', text: ' gap' }] },
      { message_id: 202, message_seq: 202, real_seq: '202', time: now - 300, user_id: 7, message: [{ type: 'text', text: ' gap2' }] }
    ];
    return [{ message_id: 199, message_seq: 199, real_seq: '199', time: now - 100000, user_id: 7, message: [{ type: 'text', text: ' older' }] },
      { message_id: 198, message_seq: 198, real_seq: '198', time: now - 50000, user_id: 7, message: [{ type: 'text', text: ' inside' }] }];
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 3600, now);
    let planned;
    const result = await backfillCoverage(recorder, group, 21, '99', 1, async()=>{}, { onPlan: async gaps => { planned = gaps; }, now });
    assert.match(result, /新增指标/);
    assert.equal(planned.length, 1);
    assert.equal(planned[0].from, now - 86400);
    assert.equal(planned[0].to, now - 3600);
    assert.equal(calls, 2);
    assert.deepEqual(recorder.store.coverage(21, 'metrics').map(row => ({ ...row })), [{ from_at: now - 86400, to_at: now }]);
  } finally { recorder.close(); }
});

test('probeGroups requires an ok get_group_list result', async () => {
  const bot = { uin: ['99'], sendApi: async () => ({ status: 'ok', data: [{ group_id: 21 }] }) };
  assert.deepEqual([...(await probeGroups(bot, 100))], [21]);
  await assert.rejects(probeGroups({ uin: ['99'], sendApi: async () => ({ status: 'failed', data: [] }) }, 100), /探测失败/);
  await assert.rejects(probeGroups({ uin: [], sendApi: async () => ({}) }, 100), err => err.code === 'PROBE_NOT_READY');
  await assert.rejects(probeGroups({ uin: ['99'], sendApi: null }, 100), err => err.code === 'PROBE_UNSUPPORTED');
});

test('live coverage stays empty while the protocol probe fails', { skip: !Driver }, async t => {
  const opts = options(t);
  const store = openStore(Driver, opts.filename);
  const recorder = { config: { ...opts.config, messageStatsTextGroups: [], messageStatsRetainText: false },
    phase: '就绪', closed: false, store, isGroupAllowed: () => true, log: () => {} };
  const bot = new EventEmitter();
  bot.uin = '99';
  let online = false;
  const stop = startLiveCoverage(bot, recorder, {
    interval: 100000, initialDelay: 50, probe: async () => { if (!online) throw new Error('offline'); return new Set([21]); }
  });
  try {
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal(store.liveSessions().length, 0);
    assert.equal(store.coverage(21, 'metrics').length, 0);
    online = true;
    bot.emit('connect');
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(store.liveSessions().length, 1);
  } finally { stop(); store.close(); }
});

test('v2 migration adds created_at to recall and archive tables', { skip: !Driver }, t => {
  const { filename } = options(t);
  const old = new Driver(filename);
  old.exec(initialSchema + ';' + textSchema);
  old.exec("CREATE TABLE recalled_messages (dedupe_key TEXT PRIMARY KEY) WITHOUT ROWID; INSERT INTO recalled_messages VALUES ('mid:21:1'); CREATE TABLE stats_archived_ids (hash BLOB PRIMARY KEY) WITHOUT ROWID; INSERT INTO stats_archived_ids VALUES (X'00'); PRAGMA user_version=2");
  old.close();
  const store = openStore(Driver, filename);
  const db = new Driver(filename, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 5);
    assert.ok(db.prepare('PRAGMA table_info(recalled_messages)').all().some(col => col.name === 'created_at'));
    assert.ok(db.prepare('PRAGMA table_info(stats_archived_ids)').all().some(col => col.name === 'created_at'));
    assert.ok(db.prepare('SELECT created_at FROM recalled_messages').get().created_at > 0);
  } finally { db.close(); store.close(); }
});

test('recalled_messages keeps recent keys and prunes old ones', { skip: !Driver }, t => {
  const { filename } = options(t);
  const store = openStore(Driver, filename);
  const now = Math.floor(Date.now()/1000);
  const db = new Driver(filename, { readOnly: true });
  try {
    store.forget('mid:21:1');
    assert.equal(db.prepare('SELECT count(*) n FROM recalled_messages').get().n, 1);
    store.pruneRecalls(now - 1);
    assert.equal(db.prepare('SELECT count(*) n FROM recalled_messages').get().n, 1);
    store.pruneRecalls(now + 1);
    assert.equal(db.prepare('SELECT count(*) n FROM recalled_messages').get().n, 0);
  } finally { db.close(); store.close(); }
});

test('clearTexts removes only text rows and reports batch counts', {skip:!Driver}, async t => {
  const opts = options(t);
  __setFulltextEnabledForTests(true);
  Object.assign(opts.config, { messageStatsTextGroups: [], messageStatsTextRetentionDays: 90, messageStatsTextPerUser: 2000 });
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  try {
    await recorder.start();
    for (let id = 1; id <= 3; id++) recorder.record(event({ time: now, message_id: id }));
    recorder.flush();
    assert.equal(recorder.store.textCount(), 3);
    assert.equal(recorder.store.clearTexts(2), 2);
    assert.equal(recorder.store.textCount(), 1);
    assert.equal(recorder.store.clearTexts(2), 1);
    assert.equal(recorder.store.textCount(), 0);
    const db = new Driver(opts.filename, { readOnly: true });
    try { assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n, 3); }
    finally { db.close(); }
  } finally { recorder.close(); }
});

test('atomic write, group-scoped dedupe, NULL ids, monotonic snapshots and cleanup', { skip: !Driver }, t => {
  const { filename } = options(t);
  const store = openStore(Driver, filename);
  const row = parse(event({ sender: { nickname: '最新' } }));
  const earlier = parse(event({ time: row.occurred_at - 1, message_id: null, sender: { nickname: '旧' } }));
  const otherGroup = parse(event({ group_id: 22 }));
  const read = new Driver(filename, { readOnly: true });
  try {
    assert.throws(() => store.write([row, { ...earlier, occurred_at: null }]));
    assert.equal(read.prepare('SELECT count(*) n FROM messages').get().n, 0);
    assert.deepEqual(store.write([row, row, otherGroup, earlier, earlier]),
      { inserted: 4, duplicates: 1, missingId: 2 });
    assert.equal(read.prepare('SELECT latest_nickname FROM users').get().latest_nickname, '最新');
    assert.equal(store.prune(row.occurred_at), 2);
    assert.equal(read.prepare('SELECT count(*) n FROM messages').get().n, 2);
  } finally { read.close(); store.close(); }
});

test('message mentions resolve reply targets, dedupe on re-write and cascade with messages', { skip: !Driver }, async t => {
  const opts = options(t);
  __setFulltextEnabledForTests(false);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now()/1000);
  const make = (id, uid, at, message) => normalizeGroupMessage({ message_type: 'group', self_id: '99', group_id: 21,
    user_id: uid, message_id: id, message_seq: id, time: at, message }, opts.config, allowed);
  try {
    await recorder.start();
    const target = make(501, 7, now - 5000, [{ type: 'text', text: 'target' }]);
    const replier = make(502, 8, now - 4000, [{ type: 'reply', id: '501' }, { type: 'at', qq: '9' }]);
    recorder.store.write([target, replier], opts.config);
    const db = new Driver(opts.filename, { readOnly: true });
    try {
      const rows = db.prepare(`SELECT message_row_id,user_id,kind,target_id,target_message_id,n
        FROM message_mentions ORDER BY kind,target_id`).all().map(row => ({ ...row }));
      assert.deepEqual(rows, [
        { message_row_id: 2, user_id: 8, kind: 'at', target_id: 9, target_message_id: null, n: 1 },
        { message_row_id: 2, user_id: 8, kind: 'reply', target_id: 7, target_message_id: '501', n: 1 }
      ]);
      recorder.store.write([replier], opts.config);
      assert.equal(db.prepare('SELECT count(*) n FROM message_mentions').get().n, 2);
      recorder.store.prune(now + 1);
      assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n, 0);
      assert.equal(db.prepare('SELECT count(*) n FROM message_mentions').get().n, 0);
    } finally { db.close(); }
  } finally { recorder.close(); }
});

test('busy lock keeps the queue and retries without pausing; disabled collection still runs cleanup', { skip: !Driver }, async t => {
  const opts = options(t);
  const notices = [];
  const recorder = new MessageRecorder({ ...opts, notify: msg => notices.push(msg) });
  await recorder.start();
  const blocker = new Driver(opts.filename);
  try {
    blocker.exec('BEGIN IMMEDIATE');
    recorder.record(event({ time: 1 }));
    recorder.flush();
    assert.equal(recorder.queue.length, 1);
    assert.equal(recorder.phase, '就绪');
    assert.equal(recorder.busy, true);
    assert.equal(notices.length, 0);
    blocker.exec('ROLLBACK');
    recorder.flush();
    assert.equal(recorder.queue.length, 0);
    assert.equal(recorder.busy, false);
    assert.equal(notices.length, 0);
    opts.config.messageStatsEnabled = false;
    recorder.record(event());
    clearTimeout(recorder.cleanupTimer);
    recorder.clean();
    assert.equal(blocker.prepare('SELECT count(*) n FROM messages').get().n, 0);
  } finally { recorder.close(); blocker.close(); }
});

test('low disk and schema downgrade leave existing data untouched', { skip: !Driver }, async t => {
  const opts = options(t);
  const low = new MessageRecorder({ ...opts, diskSpace: () => 1 });
  await low.start();
  assert.equal(low.phase, '已暂停');
  assert.equal(fs.existsSync(opts.filename), false);
  low.close();
  const future = new Driver(opts.filename);
  future.exec('CREATE TABLE future(x); PRAGMA user_version=6');
  future.close();
  assert.throws(() => openStore(Driver, opts.filename), /高于当前版本/);
  const read = new Driver(opts.filename, { readOnly: true });
  assert.equal(read.prepare('PRAGMA user_version').get().user_version, 6);
  read.close();
});

test('disk full rolls back the batch, retains the queue and recovers once', { skip: !Driver }, async t => {
  let db;
  class LimitedDatabase extends Driver {
    constructor(...args) { super(...args); db = this; }
  }
  const recorder = new MessageRecorder({ ...options(t), driver: async () => LimitedDatabase });
  await recorder.start();
  try {
    db.exec('PRAGMA max_page_count=' + db.prepare('PRAGMA page_count').get().page_count);
    for (let i = 0; i < 500; i++) recorder.record(event({ message_id: i }));
    recorder.flush();
    assert.equal(recorder.phase, '已暂停');
    assert.match(recorder.reason, /full|磁盘已满/);
    assert.equal(recorder.queue.length, 500);
    assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n, 0);
    db.exec('PRAGMA max_page_count=10000');
    recorder.checkHealth();
    assert.equal(recorder.queue.length, 0);
    assert.equal(db.prepare('SELECT count(*) n FROM messages').get().n, 500);
  } finally { recorder.close(); }
});

test('raw group listener records a burst once and status reads persisted data off-thread', { skip: !Driver }, async t => {
  const opts = options(t);
  const bot = new EventEmitter();
  const recorder = registerMessageStats(bot, opts);
  try {
    assert.equal(registerMessageStats(bot, opts), recorder);
    for (let i = 0; i < 10; i++) bot.emit('message.group', event({ message_id: i }));
    await recorder.start();
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(recorder.totals.inserted, 10);
    assert.match(await messageStatsStatus(21), /库内 10 条/);
    // 关闭时仍须排空多于一批的积压。
    for (let i = 10; i < 1030; i++) bot.emit('message.group', event({ message_id: i }));
    recorder.close();
    recorder.close();
    const read = new Driver(opts.filename, { readOnly: true });
    assert.equal(read.prepare('SELECT count(*) n FROM messages').get().n, 1030);
    read.close();
  } finally { recorder.close(); }
});

test('stats command args parse mode, days and reject bad tokens', () => {
  const now = 1797000000;
  assert.equal(parseStatsArgs('#发言统计', now).mode, 'member');
  assert.equal(parseStatsArgs('#发言统计 30天', now).days, 30);
  assert.equal(parseStatsArgs('#发言统计 全部', now).days, null);
  assert.equal(parseStatsArgs('#发言统计群 7天', now).mode, 'group');
  assert.equal(parseStatsArgs('#群发言统计 全部', now).mode, 'group');
  assert.throws(() => parseStatsArgs('#发言统计 昨天', now), /用法/);
  assert.throws(() => parseStatsArgs('#发言统计 0天', now), /用法/);
});

test('stats report aggregates group and member data', { skip: !Driver }, async t => {
  const opts = options(t);
  __setFulltextEnabledForTests(false);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now() / 1000);
  const base = now - 3 * 86400;
  const make = (id, uid, at, message) => normalizeGroupMessage({ message_type: 'group', self_id: '99',
    group_id: 21, user_id: uid, message_id: id, message_seq: id, time: at,
    sender: { card: '用户' + uid, nickname: '用户' + uid }, message }, opts.config, allowed);
  try {
    await recorder.start();
    recorder.store.write([
      make(1, 7, base, [{ type: 'text', text: '你好呀' }]),
      make(2, 8, base + 3600, [{ type: 'text', text: '早上好' }, { type: 'image', data: { file: 'x.jpg' } }]),
      make(3, 7, base + 86400, [{ type: 'text', text: '晚安' }, { type: 'at', qq: '8' }]),
      make(4, 8, base + 86400 + 7200, [{ type: 'reply', id: '3' }]),
      make(5, 9, base + 2 * 86400, [{ type: 'text', text: '哈哈哈' }])
    ], opts.config);
    const group = buildGroupStats(recorder.store, 21, { now, groupName: '测试群' });
    assert.equal(group.fields.total, 5);
    assert.equal(group.fields.activeDays, 3);
    assert.equal(group.fields.totalDays, 4);
    assert.ok(group.fields.chars > 0);
    assert.ok(group.fields.types.length >= 2);
    assert.equal(group.chartData.hours.reduce((sum, n) => sum + n, 0), 5);
    assert.equal(group.chartData.calendarMonths.length, 12);
    assert.equal(group.chartData.days60.length, 60);
    assert.ok(group.fields.ranking.length >= 2);
    assert.ok(group.fields.bestPairs.length >= 1);
    const member = buildMemberStats(recorder.store, 21, { now, userId: 7, groupName: '测试群' });
    assert.equal(member.fields.total, 2);
    assert.ok(member.fields.rank >= 1 && member.fields.rank <= 2);
    assert.ok(Array.isArray(member.fields.tags) && member.fields.tags.length >= 1);
    assert.deepEqual(Object.keys(member.chartData.radar).sort(), ['depth', 'face', 'interact', 'night', 'talk']);
    assert.ok(member.chartData.radarAvg.talk > 0);
    assert.ok(member.fields.myInteractions.length >= 1);
    assert.ok(member.fields.interactionsToMe.length >= 1);
  } finally {
    __setFulltextEnabledForTests(true);
    recorder.close();
  }
});
test('other-member query policy supports off/admin/master/all', () => {
  const member = { user_id: 1 };
  const admin = { user_id: 2, sender: { role: 'admin' } };
  const owner = { user_id: 3, member: { is_owner: true } };
  const master = { user_id: 4, isMaster: true };
  const target = 99;
  assert.equal(canQueryMember(member, 1, 'off'), true, '查自己永远允许');
  assert.equal(canQueryMember(member, target, 'off'), false);
  assert.equal(canQueryMember(member, target, 'admin'), false);
  assert.equal(canQueryMember(admin, target, 'admin'), true);
  assert.equal(canQueryMember(owner, target, 'admin'), true);
  assert.equal(canQueryMember(master, target, 'admin'), true);
  assert.equal(canQueryMember(admin, target, 'master'), false);
  assert.equal(canQueryMember(master, target, 'master'), true);
  assert.equal(canQueryMember(member, target, 'all'), true);
  assert.equal(canQueryMember(undefined, target, 'all'), true);
});

test('stats config accepts the all policy and rejects unknown values', () => {
  assert.equal(normalizeStatsConfig({ ...defaultConfig, messageStatsOthersDetail: 'all' }).messageStatsOthersDetail, 'all');
  assert.equal(normalizeStatsConfig({ ...defaultConfig, messageStatsBackfill: 'recent' }).messageStatsBackfill, 'recent');
  assert.throws(() => normalizeStatsConfig({ ...defaultConfig, messageStatsOthersDetail: 'everyone' }), /无效的他人统计查询权限/);
});

test('manual bot list adds, filters, removes and feeds sql', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-bots-'));
  const file = path.join(dir, 'bots.json');
  __setBotsFileForTests(file);
  try {
    assert.equal(isExcludedUin(84227871), false);
    const added = addBotAccounts([{ id: 84227871, name: 'Yunzai-Bot' }, { id: 750947502, name: 'qqbot' }], { by: 1 });
    assert.deepEqual(added.added, [84227871, 750947502]);
    assert.equal(isExcludedUin(84227871), true);
    const sql = notBotSql('user_id');
    assert.match(sql, /IN \(84227871,750947502\)/);
    assert.match(sql, /BETWEEN 3889000000 AND 3889999999/);
    assert.deepEqual(addBotAccounts([{ id: 84227871 }]).existed, [84227871]);
    const removed = removeBotAccounts([750947502, 123456]);
    assert.deepEqual(removed.removed, [750947502]);
    assert.deepEqual(removed.missing, [123456]);
    assert.equal(isExcludedUin(84227871), true);
    assert.equal(isExcludedUin(750947502), false);
  } finally {
    __setBotsFileForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mentionEdges follows manual bot list changes without reopening store', { skip: !Driver }, async t => {
  const opts = options(t);
  __setFulltextEnabledForTests(false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-bots-edge-'));
  __setBotsFileForTests(path.join(dir, 'bots.json'));
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now() / 1000);
  const make = (id, uid, at, message) => normalizeGroupMessage({ message_type: 'group', self_id: '99',
    group_id: 21, user_id: uid, message_id: id, message_seq: id, time: at, message }, opts.config, allowed);
  try {
    await recorder.start();
    recorder.store.write([
      make(1, 3463269864, now - 600, [{ type: 'at', qq: '7' }]),
      make(2, 8, now - 500, [{ type: 'at', qq: '7' }])
    ], opts.config);
    assert.equal(recorder.store.mentionEdges(21, now - 3600, now + 1).length, 2);
    addBotAccounts([{ id: 3463269864, name: '测试人机' }]);
    const edges = recorder.store.mentionEdges(21, now - 3600, now + 1);
    assert.equal(edges.length, 1, '加入名单后应立即从关系网边里消失');
    assert.equal(Number(edges[0].user_id), 8);
  } finally {
    recorder.close();
    __setBotsFileForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backfillCoverage recent mode skips big gaps and fills small ones', { skip: !Driver }, async t => {
  const now = Math.floor(Date.now() / 1000);
  let calls = 0;
  const group = { getChatHistory: async () => {
    calls++;
    return [{ message_id: 55, message_seq: 55, real_seq: '55', time: now - 1200, user_id: 7 }];
  } };
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 7200, now);
    const big = await backfillCoverage(recorder, group, 21, '99', 1, async()=>{},
      { now, gapSince: now - 86400, maxGapSeconds: 3 * 3600 });
    assert.match(big, /没有需要自动补录的近期小空洞/);
    assert.equal(calls, 0, '大洞不应发起历史请求');
  } finally { recorder.close(); }

  const opts2 = options(t);
  const recorder2 = new MessageRecorder(opts2);
  try {
    await recorder2.start();
    recorder2.store.addCoverage(21, 'metrics', now - 86400, now - 2400);
    recorder2.store.addCoverage(21, 'metrics', now - 1200, now);
    const small = await backfillCoverage(recorder2, group, 21, '99', 1, async()=>{},
      { now, gapSince: now - 86400, maxGapSeconds: 3 * 3600 });
    assert.match(small, /本轮补录/);
  } finally { recorder2.close(); }
});

test('wordcloud dict adds, validates, removes and feeds filter', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-dict-'));
  __setDictFileForTests(path.join(dir, 'dict.json'));
  try {
    assert.deepEqual(dictWords('stop'), []);
    const added = addDictWords('stop', ['The', ' steam ', 'steam', 'a', '坏 词']);
    assert.deepEqual(added.added, ['the', 'steam']);
    assert.equal(added.rejected.length, 2);
    const custom = addDictWords('custom', ['星布谷地', 'a']);
    assert.deepEqual(custom.added, ['星布谷地']);
    assert.deepEqual(custom.rejected.map(item => item.word), ['a']);
    assert.ok(dictSignature().includes('the'));
    const removed = removeDictWords('stop', ['the', 'nope']);
    assert.deepEqual(removed.removed, ['the']);
    assert.deepEqual(removed.missing, ['nope']);
    assert.deepEqual(dictWords('stop'), ['steam']);
    assert.deepEqual(parseWordCommand('词云专有词添加猫猫哇'), { action: 'add', words: ['猫猫哇'] });
    assert.deepEqual(parseWordCommand('词云专有词添加 猫猫哇'), { action: 'add', words: ['猫猫哇'] });
    assert.deepEqual(parseWordCommand('#kh词云排除词 删除 the steam'), { action: 'remove', words: ['the', 'steam'] });
    assert.deepEqual(parseWordCommand('词云排除词 添加 a，b'), { action: 'add', words: ['a', 'b'] });
    assert.deepEqual(parseWordCommand('词云专有词'), { action: 'view', words: [] });
  } finally {
    __setDictFileForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gap report summarizes coverage gaps and days', () => {
  const now = 1797000000;
  const store = {
    coverage: () => [{ from_at: now - 7200, to_at: now - 3600 }],
    liveSessions: () => [],
    read: () => [{ n: 3 }]
  };
  const { fields } = buildGapReport(store, 21, { days: 1, now });
  assert.equal(fields.gapCount, 2);
  assert.equal(fields.gaps.length, 2);
  assert.equal(fields.gaps[0].messages, 3);
  assert.ok(fields.bars.some(bar => bar.kind === 'gap'));
  assert.ok(fields.bars.some(bar => bar.kind === 'cover'));
  assert.ok(fields.coverageText.endsWith('%'));
  assert.equal(fields.dayRows.length, 1);
});

test('backfill pageSize caps history requests', { skip: !Driver }, async t => {
  const opts = options(t);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now() / 1000);
  const counts = [];
  const group = { getChatHistory: async (seq, count) => {
    counts.push(count);
    return [{ message_id: 1, message_seq: 1, real_seq: '1', time: now - 100, user_id: 7 }];
  } };
  try {
    await recorder.start();
    recorder.store.addCoverage(21, 'metrics', now - 86400, now - 7200);
    recorder.store.addCoverage(21, 'metrics', now - 7000, now - 3600);
    recorder.store.addCoverage(21, 'metrics', now - 3500, now);
    await backfillCoverage(recorder, group, 21, '99', 1, async()=>{},
      { now, pageSize: 120, maxPages: 3 });
    assert.ok(counts.length > 0, '应至少请求一次历史');
    assert.ok(counts.every(count => count <= 120), '页大小不得超过 pageSize：' + counts.join(','));
  } finally { recorder.close(); }
});

test('bot accounts are excluded from stats and relation edges', { skip: !Driver }, async t => {
  const opts = options(t);
  __setFulltextEnabledForTests(false);
  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now() / 1000);
  const base = now - 3600;
  const make = (id, uid, at, message) => normalizeGroupMessage({ message_type: 'group', self_id: '99',
    group_id: 21, user_id: uid, message_id: id, message_seq: id, time: at,
    sender: { card: '用户' + uid, nickname: '用户' + uid }, message }, opts.config, allowed);
  try {
    await recorder.start();
    recorder.store.write([
      make(1, 7, base, [{ type: 'text', text: '你好' }]),
      make(2, 3889017521, base + 60, [{ type: 'text', text: '机器人播报' }]),
      make(3, 4019169662, base + 120, [{ type: 'text', text: '机器人播报二' }]),
      make(4, 2854196310, base + 180, [{ type: 'text', text: '欢迎新人' }]),
      make(5, 7, base + 240, [{ type: 'at', qq: '3889017521' }, { type: 'text', text: 'hi' }])
    ], opts.config);
    const group = buildGroupStats(recorder.store, 21, { now, groupName: '测试群' });
    assert.equal(group.fields.total, 2, '机器人发言不应计入总数');
    assert.ok(group.fields.ranking.every(item => !isExcludedUin(item.id)));
    assert.equal(recorder.store.mentionEdges(21, base - 60, now + 60).length, 0, '@机器人不算互动');
    assert.equal(isExcludedUin(3889017521), true);
    assert.equal(isExcludedUin(4019169662), true);
    assert.equal(isExcludedUin(2854196310), true);
    assert.equal(isExcludedUin(7), false);
  } finally {
    __setFulltextEnabledForTests(true);
    recorder.close();
  }
});

test('message-stats app registers every command handler', () => {
  const source = fs.readFileSync(new URL('../apps/message-stats.js', import.meta.url), 'utf8');
  for (const name of ['groupRelations', 'personalRelations', 'replyRelationGraph', 'groupStats', 'personalStats', 'sendStatsReport', 'addBots', 'removeBots', 'viewBots', 'gapView', 'wordStop', 'wordCustom', 'backfill', 'maintain']) {
    assert.match(source, new RegExp('async ' + name + '\\s*\\('), '缺少 handler: ' + name);
  }
});

test('data/fulltext.txt matches FULLTEXT_HASH when the file exists', () => {
  const file = path.resolve(fileURLToPath(new URL('../data/fulltext.txt', import.meta.url)));
  if (!fs.existsSync(file)) return; // data/ 不入库，发布包里没有这个文件是正常的
  assert.equal(checkFulltextFile(file), true,
    'data/fulltext.txt 与 FULLTEXT_HASH 不一致：改文案后没同步哈希，正文闸门会静默关闭');
});

test('word cloud respects text-retention switch and builds words from texts', { skip: !Driver }, async t => {
  const opts = options(t);
  opts.config.messageStatsTextRetentionDays = 730;
  opts.config.messageStatsTextPerUser = 20000;
  const cfg = opts.config;
  assert.equal(canWordCloud({ ...cfg, messageStatsRetainText: false }, 21), false);
  assert.equal(canWordCloud(cfg, 21), true);

  const recorder = new MessageRecorder(opts);
  const now = Math.floor(Date.now() / 1000);
  const make = (id, uid, text) => normalizeGroupMessage({ message_type: 'group', self_id: '99', group_id: 21,
    user_id: uid, message_id: id, message_seq: id, time: now - 100 + id,
    sender: { card: '用户' + uid, nickname: '用户' + uid }, message: [{ type: 'text', text }] }, cfg, allowed);
  try {
    await recorder.start();
    recorder.store.write([
      make(1, 7, '原神抽卡歪了 大豪斯'),
      make(2, 8, '原神抽卡又歪了 难绷'),
      make(3, 7, '原神抽卡保底 难绷'),
      make(4, 9, '张三说原神抽卡概率有问题')
    ], cfg);
    const cloud = await buildWordCloud(recorder.store, 21, { start: 0, end: now + 1, config: cfg });
    assert.equal(cloud.enabled, true);
    assert.ok(cloud.words.length >= 1);
    assert.ok(cloud.words.every(word => typeof word.text === 'string' && word.count > 0));
    assert.ok(['jieba', 'segmenter'].includes(cloud.source));
    const dictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kh-dict-wc-'));
    __setDictFileForTests(path.join(dictDir, 'd.json'));
    try {
      addDictWords('stop', ['抽卡']);
      const filtered = await buildWordCloud(recorder.store, 21, { start: 0, end: now + 1, config: cfg });
      assert.ok(filtered.words.every(word => word.text !== '抽卡'), '用户排除词应生效');
    } finally {
      __setDictFileForTests(null);
      fs.rmSync(dictDir, { recursive: true, force: true });
    }
    const member = await buildWordCloud(recorder.store, 21, { start: 0, end: now + 1, userId: 7, config: cfg });
    assert.equal(member.enabled, true);
    assert.ok(member.words.length >= 1);
    const usage = await buildWordUsage(recorder.store, 21, { start: 0, end: now + 1, word: '原神', config: cfg, limit: 2 });
    assert.equal(usage.enabled, true);
    assert.equal(usage.userCount, 3);
    assert.equal(usage.totalCount, 4);
    assert.equal(usage.users.length, 2);
    assert.equal(usage.users[0].id, 7);
    assert.equal(usage.users[0].count, 2);
    const noText = await buildWordUsage(recorder.store, 21, { start: 0, end: now + 1, word: '原神', config: { ...cfg, messageStatsRetainText: false } });
    assert.equal(noText.enabled, false);
  } finally {
    recorder.close();
  }
});

test('rhythm board computes indices and filters low-sample members', () => {
  const rows = [
    { id: 1, n: 20, night: 4, morning: 6, active_days: 3, night_days: 2 },
    { id: 2, n: 30, night: 0, morning: 10, active_days: 5, night_days: 0 },
    { id: 3, n: 10, night: 5, morning: 2, active_days: 1, night_days: 1 }
  ];
  const dayRows = [
    { id: 1, local_date: 20261201, first_hour: 5 },
    { id: 1, local_date: 20261202, first_hour: 7 },
    { id: 1, local_date: 20261203, first_hour: 8 },
    { id: 2, local_date: 20261201, first_hour: 9 },
    { id: 2, local_date: 20261202, first_hour: 10 },
    { id: 2, local_date: 20261203, first_hour: 11 },
    { id: 2, local_date: 20261204, first_hour: 12 },
    { id: 2, local_date: 20261205, first_hour: 13 },
    { id: 3, local_date: 20261201, first_hour: 2 }
  ];
  const store = {
    read(sql) { return /first_hour/.test(sql) ? dayRows : rows; },
    memberNames() { return new Map([[1, '甲'], [2, '乙'], [3, '丙']]); }
  };
  const board = buildRhythmBoard(store, 21, 0, 100);
  assert.equal(board.eligibleCount, 2);
  assert.deepEqual(board.boards.night.map(x => x.id), [1, 2]);
  assert.equal(board.boards.night[0].scoreText, '20%');
  assert.match(board.boards.night[0].detail, /凌晨 4 条 \/ 共 20 条/);
  assert.equal(board.boards.early[0].scoreText, '67%');
  assert.match(board.boards.early[0].detail, /2\/3 天/);
  assert.equal(board.boards.health[0].scoreText, '76');
  assert.equal(board.boards.health[1].scoreText, '65');
  assert.ok(!board.members.some(m => m.id === 3));
});

test('bot list masks QQ numbers for accounts outside the current group', async () => {
  const { default: template } = await import('art-template');
  const sample = [
    { id: 10001, name: '本群人机', addedAt: 1797000000000 },
    { id: 20002, name: '短号外群人机', addedAt: 1797000000000 },
    { id: 3456789012, name: '长号外群人机', addedAt: 1797000000000 }
  ];
  const groupRows = buildBotViewRows(sample, {
    gid: 21,
    names: new Map([[10001, '本群名片']]),
    groupMemberIds: new Set([10001, 99999]),
    formatDay: () => '2026/12/17'
  });
  assert.equal(groupRows[0].masked, false);
  assert.equal(groupRows[0].displayId, '10001');
  assert.equal(groupRows[0].mosaic, null);
  assert.equal(groupRows[0].name, '本群名片');
  assert.equal(groupRows[1].masked, true);
  assert.equal(groupRows[1].displayId, '');
  assert.equal(groupRows[2].masked, true);
  assert.equal(groupRows[2].displayId, '');
  assert.ok(groupRows[2].mosaic.width > groupRows[1].mosaic.width, '更长 QQ 号应生成更宽的马赛克');
  assert.deepEqual(buildQqMosaic(3456789012), groupRows[2].mosaic, '同一 QQ 号应确定性生成相同纹样');
  assert.notDeepEqual(buildQqMosaic(3456789012), buildQqMosaic(3456789013), '不同 QQ 号应生成不同纹样');

  const failedFetchRows = buildBotViewRows(sample, { gid: 21, groupMemberIds: null });
  assert.equal(failedFetchRows.every(row => row.masked && row.displayId === '' && row.mosaic), true);

  const privateRows = buildBotViewRows(sample, { gid: 0, groupMemberIds: null });
  assert.equal(privateRows.every(row => !row.masked && row.displayId === String(row.id) && row.mosaic === null), true);

  const tpl = fs.readFileSync(new URL('../resources/template/bots.html', import.meta.url), 'utf8');
  const html = template.render(tpl, {
    khFontCss: '',
    bodyScale: '',
    total: groupRows.length,
    hasMasked: true,
    footer: 'test',
    bots: groupRows.map(({ id, ...rest }) => ({ ...rest, avatar: '' }))
  });
  assert.match(html, /10001/);
  assert.doesNotMatch(html, /20002/);
  assert.doesNotMatch(html, /3456789012/);
  assert.match(html, /class="qq-mosaic"/);
});



/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-12 18:26:02
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-26 18:06:42
 * @FilePath: /kh-plugin/components/config.js
 * @Description: 配置文件管理
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { fileURLToPath } from 'node:url';

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configDir = path.join(pluginRoot, 'config');
const defaultConfigPath = path.join(configDir, 'default_config.yaml');
const userConfigPath = path.join(configDir, 'config.yaml');
const legacyDataRoot = path.join(process.cwd(), 'data', 'who_are_you_plugin');  //兼容旧版插件数据目录，将旧版配置从yunzai/data迁移至插件目录下
const legacyConfigDir = path.join(legacyDataRoot, 'config');
const legacyDefaultConfigPath = path.join(legacyConfigDir, 'default_config.yaml');
const legacyUserConfigPath = path.join(legacyConfigDir, 'config.yaml');

export const systemConfig = Object.freeze({
  avatarFetchTimeout: 5000,
  dataFolderName: 'who_are_you_plugin',
  redisPrefix: 'Yunzai:plugin:who_are_you',
  lockKeyOperation: ':lock:operation',
  lockTTL: 3600
});

const NOTIFY_RULE_KEYS = ['avatar', 'nickname', 'title', 'card', 'role'];

function normalizeNotifyRule(rule) {
  if (!rule || typeof rule !== 'object') rule = {};
  const out = {};
  for (const key of NOTIFY_RULE_KEYS) {
    out[key] = rule[key] !== false;
  }
  return out;
}

function normalizeNotifyRules(value) {
  if (!value || typeof value !== 'object') {
    return { default: normalizeNotifyRule(null), groups: {} };
  }
  const def = normalizeNotifyRule(value.default);
  const rawGroups = value.groups;
  const groups = {};
  if (rawGroups && typeof rawGroups === 'object' && !Array.isArray(rawGroups)) {
    for (const [gid, rule] of Object.entries(rawGroups)) {
      const num = Number(gid);
      if (Number.isFinite(num) && num > 0) {
        groups[num] = normalizeNotifyRule(rule);
      }
    }
  }
  return { default: def, groups };
}

/** 正常运行时 default_config.yaml 是用户配置默认值的唯一来源。 */
export const defaultConfig = Object.freeze({
  messageStatsEnabled: true,
  messageStatsRetentionDays: 730,
  messageStatsExcludeGroups: [],
  messageStatsRetainText: false,
  messageStatsTextGroups: [],
  messageStatsTextRetentionDays: 90,
  messageStatsTextPerUser: 2000,
  messageStatsOthersDetail: 'admin',
  messageStatsRollup: false,
  messageStatsHourlyDays: 180,
  messageStatsBackfillDays: 0,
  messageStatsAutoBackfillDays: 30,
  messageStatsBackfill: 'manual',
  messageStatsRelationMembers: 15,
  linkedGroups: [],
  maxSaveLength: 100,
  maxRenderLength: 10,
  reverseHistoryThreshold: 999,
  autoUpdateGroups: [],
  updateSchedule: '30 3 * * *',
  orphanScanSchedule: '30 4 * * *',
  htmlCacheCleanSchedule: '0 4 * * *',
  notifyGroups: [],
  leaveNoticeAllGroups: false,
  leaveNoticeGroups: [],
  maxNotifyRenderLength: 2,
  monitorCD: 600,
  wordcloudRankLimit: 20,
  rankLimit: 50,
  rankShowLeftMembers: true,
  renderScale: 120,
  pokeEnabled: false,
  pokeGroups: [],
  pokeEarliestCount: 2,
  pokeLatestCount: 3,
  pokeRenderScale: 100,
  pokeRecallSeconds: 60,
  pokeCooldownSeconds: 30,
  pokeCooldownMessages: 10,
  groupWhitelist: [],
  groupBlacklist: [],
  userBlacklist: [],
  divingGroups: [],
  notifyRules: Object.freeze({
    default: Object.freeze({ avatar: true, nickname: true, title: true, card: true, role: true }),
    groups: Object.freeze({})
  })
});

const configFields = Object.freeze(Object.keys(defaultConfig));
const hiddenTextFields = new Set(['messageStatsRetainText', 'messageStatsTextGroups', 'messageStatsTextRetentionDays', 'messageStatsTextPerUser']);
const numericFields = new Set(['maxSaveLength', 'maxRenderLength', 'reverseHistoryThreshold', 'maxNotifyRenderLength', 'monitorCD', 'wordcloudRankLimit', 'rankLimit', 'renderScale',
  'pokeEarliestCount', 'pokeLatestCount', 'pokeRenderScale', 'pokeRecallSeconds', 'pokeCooldownSeconds', 'pokeCooldownMessages',
  'messageStatsRetentionDays', 'messageStatsTextRetentionDays', 'messageStatsTextPerUser', 'messageStatsHourlyDays', 'messageStatsBackfillDays', 'messageStatsAutoBackfillDays', 'messageStatsRelationMembers']);
const arrayFields = new Set(['linkedGroups', 'autoUpdateGroups', 'notifyGroups', 'leaveNoticeGroups', 'groupWhitelist', 'groupBlacklist', 'userBlacklist', 'divingGroups',
  'messageStatsExcludeGroups', 'messageStatsTextGroups', 'pokeGroups']);
const header = `# =======================================
# 请将需要自定义的配置项从 default_config.yaml 复制到本文件并填写值。未在这里定义的配置将采用default_config.yaml的默认值。
# 修改后即时生效。
# 手动编辑请确保格式正确。
# 如需反馈问题或建议可加群134086404
# =======================================
`;

function ensurePaths() { fs.mkdirSync(configDir, { recursive: true }); }

function migrateLegacyConfigIfNeeded() {
  if (fs.existsSync(userConfigPath) || !fs.existsSync(legacyUserConfigPath)) return false;
  fs.copyFileSync(legacyUserConfigPath, userConfigPath);
  if (!fs.existsSync(defaultConfigPath) && fs.existsSync(legacyDefaultConfigPath)) fs.copyFileSync(legacyDefaultConfigPath, defaultConfigPath);
  return true;
}

function parseYaml(file, label) {
  try { return YAML.parse(fs.readFileSync(file, 'utf8')) || {}; }
  catch (error) { throw new Error(`${label} YAML 格式错误：${error.message}`); }
}

function normalizeLinkedGroups(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map(item => Array.isArray(item) ? item : (item?.groupIds ?? item?.groups ?? item))
    .map(group => Array.isArray(group) ? group : String(group ?? '').split(/[，,\s]+/))
    .map(group => [...new Set(group.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))])
    .filter(group => group.length > 0);
}

let previousStatsConfig;

export function normalizeStatsConfig(config) {
  const { messageStatsEnabled, messageStatsRetentionDays, messageStatsExcludeGroups } = config;
  if (typeof messageStatsEnabled !== 'boolean') throw new Error('messageStatsEnabled 必须为布尔值');
  if (!Number.isSafeInteger(messageStatsRetentionDays) || messageStatsRetentionDays < 1) {
    throw new Error('messageStatsRetentionDays 必须为正整数');
  }
  const { messageStatsRetainText, messageStatsTextGroups, messageStatsTextRetentionDays, messageStatsTextPerUser, messageStatsOthersDetail } = config;
  if (typeof messageStatsRetainText !== 'boolean') throw new Error('messageStatsRetainText 必须为布尔值');
  for (const [name, value] of Object.entries({ messageStatsTextRetentionDays, messageStatsTextPerUser })) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(name + ' 必须为正整数');
  }
  if (typeof config.messageStatsRollup !== 'boolean' || !Number.isSafeInteger(config.messageStatsHourlyDays) || config.messageStatsHourlyDays < 1) throw Error('长期趋势配置无效');
  if (!Number.isSafeInteger(config.messageStatsBackfillDays) || config.messageStatsBackfillDays < 0) throw new Error('补录天数须为非负整数');
  if (!Number.isSafeInteger(config.messageStatsAutoBackfillDays) || config.messageStatsAutoBackfillDays < 0) throw new Error('自动补录天数须为非负整数');
  if (!['off', 'manual', 'recent', 'on'].includes(config.messageStatsBackfill)) throw new Error('补录模式无效');
  if (!Number.isSafeInteger(config.messageStatsRelationMembers) || config.messageStatsRelationMembers < 3 || config.messageStatsRelationMembers > 60) throw new Error('关系网默认人数须在 3 到 60 之间');
  if (!['off', 'admin', 'master', 'all'].includes(messageStatsOthersDetail)) throw new Error('无效的他人统计查询权限');
  if (!Array.isArray(messageStatsTextGroups) || messageStatsTextGroups.some(id =>
    !/^\d+$/.test(String(id)) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
    throw new Error('messageStatsTextGroups 必须为有效群号数组');
  }
  if (!Array.isArray(messageStatsExcludeGroups) || messageStatsExcludeGroups.some(id =>
    !/^\d+$/.test(String(id)) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0)) {
    throw new Error('messageStatsExcludeGroups 必须为有效群号数组');
  }
  return {
    messageStatsEnabled, messageStatsRetentionDays, messageStatsRetainText, messageStatsTextRetentionDays,
    messageStatsRollup: config.messageStatsRollup, messageStatsHourlyDays: config.messageStatsHourlyDays,
    messageStatsBackfill: config.messageStatsBackfill, messageStatsBackfillDays: config.messageStatsBackfillDays,
    messageStatsAutoBackfillDays: config.messageStatsAutoBackfillDays,
    messageStatsRelationMembers: config.messageStatsRelationMembers,
    messageStatsTextPerUser, messageStatsOthersDetail, messageStatsTextGroups: [...new Set(messageStatsTextGroups.map(Number))],
    messageStatsExcludeGroups: [...new Set(messageStatsExcludeGroups.map(Number))]
  };
}

function normalize(raw = {}, fallbacks = defaultConfig) {
  const out = {};
  for (const field of configFields) {
    const fallback = fallbacks[field] ?? defaultConfig[field];
    let value = raw[field] ?? fallback;
    if (field.startsWith('messageStats') && raw[field] === null) value = null;
    if (numericFields.has(field)) {
      value = Math.max(0, Math.floor(Number(value) || 0));
      if (field === 'maxSaveLength') value = Math.max(1, value);
      if (field === 'rankLimit') value = Math.min(500, Math.max(1, value));
      if (field === 'wordcloudRankLimit') value = Math.min(100, Math.max(1, value));
      if (field === 'pokeEarliestCount' || field === 'pokeLatestCount') value = Math.min(50, value);
      if (field === 'pokeRenderScale') value = Math.min(200, Math.max(50, value));
      if (field === 'pokeRecallSeconds') value = Math.min(120, value);
      if (field === 'pokeCooldownSeconds') value = Math.min(3600, value);
      if (field === 'pokeCooldownMessages') value = Math.min(500, value);
    }
    if (arrayFields.has(field)) {
      if (!Array.isArray(value)) value = [];
      value = field === 'linkedGroups'
        ? normalizeLinkedGroups(value)
        : [...new Set(value.map(Number).filter(Number.isFinite))];
      if (field === 'pokeGroups') value = value.filter(id => Number.isSafeInteger(id) && id > 0);
    }
    if (field === 'pokeEnabled' || field === 'rankShowLeftMembers') value = Boolean(value);
    if (field === 'updateSchedule' || field === 'orphanScanSchedule' || field === 'htmlCacheCleanSchedule') value = String(value || fallback).trim();
    if (field === 'notifyRules') value = normalizeNotifyRules(value);
    out[field] = value;
  }
  return out;
}

function equalValue(left, right) { return JSON.stringify(left) === JSON.stringify(right); }
function writeUserOverrides(overrides) {
  if (!Object.keys(overrides).length) {
    fs.writeFileSync(userConfigPath, header, 'utf8');
    return;
  }
  const doc = new YAML.Document(overrides);
  for (const key of ['updateSchedule', 'orphanScanSchedule', 'htmlCacheCleanSchedule']) {
    if (doc.has(key)) {
      const node = doc.get(key, true);
      if (node instanceof YAML.Scalar && node.value && typeof node.value === 'string' && node.value.includes('*')) {
        node.type = 'QUOTE_SINGLE';
      }
    }
  }
  const body = doc.toString({ lineWidth: 0 });
  const cleaned = body.replace(/^(\s+)"(\d+)":/gm, '$1$2:');
  fs.writeFileSync(userConfigPath, `${header}${cleaned}`, 'utf8');
}

export function loadDefaultConfig() {
  ensurePaths();
  if (!fs.existsSync(defaultConfigPath)) {
    const publicDefaults = Object.fromEntries(Object.entries(defaultConfig).filter(([key]) => !hiddenTextFields.has(key)));
    fs.writeFileSync(defaultConfigPath, YAML.stringify(publicDefaults), 'utf8');
  }
  return normalize(parseYaml(defaultConfigPath, '默认配置'), defaultConfig);
}

export function loadUserOverrides() {
  ensurePaths();
  migrateLegacyConfigIfNeeded();
  if (!fs.existsSync(userConfigPath)) writeUserOverrides({});
  const raw = parseYaml(userConfigPath, '用户配置');
  return Object.fromEntries(configFields.filter(field => raw[field] !== undefined).map(field => [field, raw[field]]));
}

export function loadUserConfig() {
  const base = loadDefaultConfig();
  const effective = normalize({ ...base, ...loadUserOverrides() }, base);
  try {
    previousStatsConfig = normalizeStatsConfig(effective);
    return { ...effective, ...previousStatsConfig };
  } catch (err) {
    console.warn('[kh-plugin] 发言统计配置无效：' + err.message);
    return {
      ...effective, ...(previousStatsConfig ?? {
        ...normalizeStatsConfig(defaultConfig),
        messageStatsEnabled: false,
        messageStatsOthersDetail: 'off',
        messageStatsBackfill: 'off'
      }), messageStatsConfigError: err.message
    };
  }
}

export function loadConfig() { return { ...systemConfig, ...loadUserConfig() }; }

export function reloadConfig() { return loadConfig(); }

// 将内部 number[][] 转为锅巴 GSubForm/GSelectGroup 所需的对象行。
export function linkedGroupsToGuoba(value) {
  return normalizeLinkedGroups(value).map(groupIds => ({ groupIds }));
}

export function linkedGroupsFromGuoba(value) {
  if (!Array.isArray(value)) return value;
  return value.map(item => Array.isArray(item) ? item : (item?.groupIds ?? item?.groupNames ?? item?.groups ?? item));
}

// 将 notifyRules.groups (object) 转为锅巴 GSubForm 数组格式
export function notifyRulesGroupsToGuoba(notifyRules) {
  const groups = notifyRules?.groups;
  if (!groups || typeof groups !== 'object') return [];
  return Object.entries(groups).map(([gid, rule]) => ({
    groupId: Number(gid),
    ...normalizeNotifyRule(rule)
  }));
}

// 将锅巴 GSubForm 数组格式转回 notifyRules.groups (object)
export function notifyRulesGroupsFromGuoba(arr) {
  if (!Array.isArray(arr)) return {};
  const groups = {};
  for (const item of arr) {
    const gid = Number(item?.groupId);
    if (Number.isFinite(gid) && gid > 0) {
      groups[gid] = normalizeNotifyRule(item);
    }
  }
  return groups;
}

// 写入局部用户覆盖；Guoba 的 linkedGroups 对象行在这里转换回兼容的 number[][]。
export function saveConfig(input = {}) {
  const base = loadDefaultConfig();
  const previous = loadUserOverrides();
  const safeInput = Object.fromEntries(configFields.filter(field => input[field] !== undefined).map(field => [field, input[field]]));
  if (safeInput.linkedGroups !== undefined) safeInput.linkedGroups = linkedGroupsFromGuoba(safeInput.linkedGroups);
  if (input.notifyRulesDefault !== undefined || input.notifyRulesGroups !== undefined) {
    safeInput.notifyRules = {
      default: normalizeNotifyRule(input.notifyRulesDefault ?? previous.notifyRules?.default ?? base.notifyRules.default),
      groups: notifyRulesGroupsFromGuoba(input.notifyRulesGroups ?? previous.notifyRules?.groups ?? base.notifyRules.groups)
    };
  }
  const effective = normalize({ ...base, ...previous, ...safeInput }, base);
  Object.assign(effective, normalizeStatsConfig(effective));
  const overrides = Object.fromEntries(configFields
    .filter(field => !equalValue(effective[field], base[field]))
    .map(field => [field, effective[field]]));
  writeUserOverrides(overrides);
  return effective;
}

export const configPaths = Object.freeze({
  pluginRoot, legacyDataRoot, configDir, defaultConfigPath, userConfigPath,
  legacyConfigDir, legacyDefaultConfigPath, legacyUserConfigPath
});
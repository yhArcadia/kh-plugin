/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-12 18:26:02
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-10-04 17:26:57
 * @FilePath: /kh-plugin/guoba.support.js
 * @Description: 锅巴入口
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */
import { pluginRoot } from './components/paths.js';
import { getConfigData, setConfigData } from './guoba/config-handler.js';
import { statistics, members, memberHistory, blacklistPreview, search, runAction } from './guoba/actions/index.js';
import configuration_schemas from './guoba/schemas/schema.js';
import { isFulltextEnabled } from './services/message-stats/fulltext.js';
import path from 'path';

const textFields = new Set(['messageStatsRetainText', 'messageStatsTextGroups', 'messageStatsTextRetentionDays', 'messageStatsTextPerUser']);

function visibleSchemas() {
  return isFulltextEnabled()
    ? [...configuration_schemas]
    : configuration_schemas.filter(item => !textFields.has(item.field));
}

export function supportGuoba() {
  const schemas = visibleSchemas();
  return {
    pluginInfo: {
      name: 'kh-plugin',
      title: 'Kh-Plugin',
      author: '渔火Arcadia',
      authorLink: 'https://github.com/yhArcadia',
      link: 'https://github.com/yhArcadia/kh-plugin',
      isV2: false,
      isV3: true,
      showInMenu: 'auto',
      iconPath: path.join(pluginRoot, 'resources/img/icon.png'),
      description: '群成员头像昵称记录留档工具，有效应对群友“改头换面”、秽土转生。(如链接打不开请把github换成gitee)'
    },
    configInfo: {
      schemas,
      getConfigData,
      setConfigData,
      actions: {
        statistics: (args, ctx) => runAction(statistics, args, ctx),
        members: (args, ctx) => runAction(members, args, ctx),
        memberHistory: (args, ctx) => runAction(memberHistory, args, ctx),
        blacklistPreview: (args, ctx) => runAction(blacklistPreview, args, ctx),
        search: (args, ctx) => runAction(search, args, ctx)
      }
    }
  };
}
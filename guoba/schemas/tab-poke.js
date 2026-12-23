/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-23 16:08:53
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-23 22:28:05
 * @FilePath: /kh-plugin/guoba/schemas/tab-poke.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import labels from './labels.js';

export default [
  { component: 'SOFT_GROUP_BEGIN', label: '拍一拍' },

  {
    field: 'pokeEnabled',
    label: labels.pokeEnabled,
    component: 'Switch',
    componentProps: { defaultValue: false },
    bottomHelpMessage: '默认关闭。开启后，群内有人拍一拍他人时，轻量发出一张被拍者最早/最近的身份记录图。'
  },

  { component: 'Divider', label: '生效范围' },
  {
    field: 'pokeGroups',
    label: labels.pokeGroups,
    component: 'GSelectGroup',
    componentProps: { multiple: true, placeholder: '留空表示全局生效' },
    bottomHelpMessage: '留空表示全局生效（仍受群白名单/黑名单、潜水群等配置制约）；配置后仅在列表中的群生效。'
  },

  { component: 'Divider', label: '展示内容' },
  {
    field: 'pokeEarliestCount',
    label: labels.pokeEarliestCount,
    component: 'InputNumber',
    componentProps: { min: 0, max: 50, precision: 0 },
    bottomHelpMessage: '展示被拍者当前保留记录中最早的若干条（更早的已因单人记录上限被丢弃）。'
  },
  {
    field: 'pokeLatestCount',
    label: labels.pokeLatestCount,
    component: 'InputNumber',
    componentProps: { min: 0, max: 50, precision: 0 },
    bottomHelpMessage: '展示被拍者当前保留记录中最近的若干条。记录不足或与最早区间重叠时不会重复展示。'
  },
  {
    field: 'pokeRenderScale',
    label: labels.pokeRenderScale,
    component: 'InputNumber',
    componentProps: { min: 50, max: 200, step: 10, precision: 0 },
    bottomHelpMessage: '拍一拍卡片专用的图片精度（百分比），独立于全局渲染精度。默认 100，建议保持 100 或更低以保证响应速度。'
  },
  {
    field: 'pokeRecallSeconds',
    label: labels.pokeRecallSeconds,
    component: 'InputNumber',
    componentProps: { min: 0, max: 120, precision: 0 },
    bottomHelpMessage: '发出记录图后延迟多少秒自动撤回，最大 120 秒；0 表示不撤回。图片成功撤回后会立即解除被拍者的冷却（拍人者冷却保留）。'
  },

  { component: 'Divider', label: '冷却' },
  {
    field: 'pokeCooldownSeconds',
    label: labels.pokeCooldownSeconds,
    component: 'InputNumber',
    componentProps: { min: 0, max: 3600, precision: 0 },
    bottomHelpMessage: '拍一拍成功后，被拍者在此时长内不会再次出图（还需同时满足下面的消息数）；拍人者在此时长内拍任何人都不处理。若记录图被成功自动撤回，被拍者冷却立即解除（拍人者冷却仍保留）。0 表示不检查时间。'
  },
  {
    field: 'pokeCooldownMessages',
    label: labels.pokeCooldownMessages,
    component: 'InputNumber',
    componentProps: { min: 0, max: 500, precision: 0 },
    bottomHelpMessage: '拍一拍成功后，被拍者需要等到群内再出现超过此数量的新消息（按 message_id 去重）才能再次出图；图片被成功自动撤回后则不再要求消息数。0 表示不检查消息数。'
  }
];

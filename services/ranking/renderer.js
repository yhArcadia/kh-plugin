/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-07 00:23:37
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-19 21:38:05
 * @FilePath: /kh-plugin/services/ranking/renderer.js
 * @Description: 排行榜渲染器
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import path from 'node:path';
import puppeteer from '../../components/puppeteer.js';
import { templateDir } from '../../components/paths.js';
import { getPluginVersion } from '../../components/version.js';
import { bodyScale, bundledFontCss } from '../../components/render.js';
import cfg from '../../../../lib/config/config.js';

const RANK_SUBTITLES = {
    '换头大王': '按换头像次数排行',
    '马甲大王': '按身份变更次数排行',
    '头像钉子户': '按当前头像使用时长排行',
    '潜水大王': '按最久未发言时长排行',
    '近期发言': '按最近发言时间排行',
    '加群大王': '按互通组内已加入群数排行',
    '最亲群友': '按互通组内共同群数量排行',
    '老资历': '按入群时长排行',
    '小资历': '按入群时长排行',
    '最老号码': '按 QQ 号码升序排行',
    '最新号码': '按 QQ 号码降序排行'
};

export async function rankRender({ gid, gname, topN, rankType, rankTitle, config, renderScale }) {

    const maxScore = Math.max(...topN.map(i => i.score));

    const renderList = topN.map(item => {
        const barWidth = maxScore > 0 ? (item.score / maxScore) * 100 : 0;
        return {
            ...item,
            barWidth,
            silenceMarkerLeft: item.showSilenceMarker && item.silenceRatio !== null
                ? Math.max(1.5, Math.min(barWidth - 1.5, barWidth * item.silenceRatio))
                : null
        };
    });

    const renderData = {
        groupName: gname,
        title: rankTitle,
        subtitleExtra: RANK_SUBTITLES[rankTitle] || '',
        limit: config.rankLimit,
        rankType: rankType,
        list: renderList,
        hasSilenceMarker: renderList.some(item => item.showSilenceMarker),
        bodyScale: bodyScale(renderScale !== undefined ? renderScale : config.renderScale),
        footer: `Created By ${cfg.package.name} v${cfg.package.version} & kh-plugin v${getPluginVersion()}`
    };

    const img = await puppeteer.screenshot('who_are_you_rank', {
        tplFile: path.join(templateDir, 'rank.html'),
        saveId: `${gid}_rank`,
        ...renderData,
        khFontCss: bundledFontCss()
    });

    return img;
}
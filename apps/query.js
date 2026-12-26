/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-12 18:26:02
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-26 18:39:19
 * @FilePath: /kh-plugin/apps/query.js
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

//渲染精度动态限制: [记录数阈值, 最高渲染精度]从上到下依次匹配
const RENDER_SCALE_LIMITS = [
    [20, 300],   //  ≤20条: 最高300精度
    [30, 200],
    [50, 100],
    [70, 80],
    [100, 50],   // ≤100条: 最高50精度
    //记录数超过上面最后一个的，采用最后一个对应精度
];
const RENDER_SCALE_FALLBACK = RENDER_SCALE_LIMITS[RENDER_SCALE_LIMITS.length - 1][1];

function capRenderScale(recordCount, userScale) {
    for (const [threshold, maxScale] of RENDER_SCALE_LIMITS) {
        if (recordCount <= threshold) return Math.min(userScale, maxScale);
    }
    return Math.min(userScale, RENDER_SCALE_FALLBACK);
}

import { isDivingGroup, isGroupAllowed } from '../utils/group-policy.js';
import { BaseApp } from '../components/base-app.js';
import { config, memberUpdater } from '../components/runtime.js';
import { getHistoryDetailed } from '../components/storage.js';
import { getGroupName } from '../utils/group-name.js';
import { encodeRedisUid } from '../utils/uid-encoder.js';
import { log } from '../utils/logger.js';
import { plainMemberFields } from '../utils/member-fields.js';
import { currentRecorder } from '../services/message-stats/listener.js';
import { canQueryMember } from '../utils/permission-policy.js';
import { renderMemberStatsImage, renderMemberRelationImage } from '../services/message-stats/showcase.js';
import { renderHistory } from '../services/history-renderer.js';

const SELF_QUERY_CMD_REG = /^(?:#?(?:kh|KH)|#开(?:合|盒))$/;

export class KhQuery extends BaseApp {
    constructor() {
        super({
            name: 'kh插件-群员历史身份（KH）',
            dsc: '查询群友身份与历史头像',
            priority: 5000,
            rule: [
                {
                    reg: '^#?(你|他)(几把|寄吧)?是?谁？?啊?？?',
                    fnc: 'who_are_you'
                },
                {
                    reg: '^#?开(合|盒)$',
                    fnc: 'who_are_you'
                },
                {
                    reg: '^#?你是？$',
                    fnc: 'who_are_you'
                },
                {
                    reg: '^#?(kh|KH)$',
                    fnc: 'who_are_you'
                },
                {
                    reg: '^#?(你是什么猫猫|nssmmm)',
                    fnc: 'who_are_you'
                }
            ]
        });
    }

    async who_are_you(e) {

        if (!e.isGroup || !e.group_id) return false;
        const trimmedMsg = String(e.msg ?? '').trim();
        if (!e.at && !SELF_QUERY_CMD_REG.test(trimmedMsg)) return false;

        const targetUid = e.at || e.user_id;
        if (!targetUid) return false;
        const isSelfQuery = String(targetUid) === String(e.user_id);

        // 1. 匹配互通群
        let isLowerKh = trimmedMsg.includes('kh') && !trimmedMsg.includes('KH');
        let isUpperKH = trimmedMsg.includes('KH');

        let targetGroupIds = [e.group_id];
        let commonGroupCount = 1;
        if ((!isSelfQuery || isUpperKH) && config.linkedGroups && Array.isArray(config.linkedGroups)) {
            const matchedGroups = config.linkedGroups.filter(g => g.includes(e.group_id));
            if (matchedGroups.length > 0) {
                const candidateGroups = [...new Set(matchedGroups.flat())].filter(g => g !== e.group_id);
                let commonGroups = [e.group_id];

                for (const gid of candidateGroups) {
                    const tgtKey = `${config.redisPrefix}:${gid}:${encodeRedisUid(targetUid)}`;
                    if (isSelfQuery) {
                        if (await redis.exists(tgtKey)) commonGroups.push(gid);
                        continue;
                    }
                    const inqKey = `${config.redisPrefix}:${gid}:${encodeRedisUid(e.user_id)}`;
                    const [inqExists, tgtExists] = await Promise.all([
                        redis.exists(inqKey),
                        redis.exists(tgtKey)
                    ]);
                    if (inqExists && tgtExists) {
                        commonGroups.push(gid);
                    }
                }
                if (isUpperKH) {
                    targetGroupIds = commonGroups; //KH对应目标渲染群为所有互通群，令commonGroupCount保持为1
                } else if (!isSelfQuery) {
                    commonGroupCount = commonGroups.length; //kh的目标群只为当前一个群，令commonGroupCount为共同数量
                }
            }
        }

        const isMultiGroup = targetGroupIds.length > 1;
        const isFullRender = isUpperKH;

        // 2. 获取数据
        let recordsInEachGroup = [];
        let corruptGroups = [];
        for (const groupId of targetGroupIds) {

            let member = null;
            let isHistorical = true;
            let currentHistory = [];

            // 获取群名
            let gname = getGroupName(groupId, e.bot);

            // 先从本地读取记录
            const historyDetail = await getHistoryDetailed(redis, config, groupId, targetUid);
            if (historyDetail.corrupt) {
                corruptGroups.push(gname);
                log.w(`KH 跳过损坏历史：群 ${groupId} 用户 ${targetUid}`);
                continue;
            }
            currentHistory = historyDetail.history;

            // 当前群的用户信息，去发起API请求
            if (groupId === e.group_id) {
                // 黑白名单过滤
                const isGroupAllowedNow = isGroupAllowed(groupId, config);

                // 用户黑名单
                const isUserBlacklisted = (config.userBlacklist || []).includes(Number(targetUid));

                // 只有群被允许，且用户不在黑名单，才拉取数据
                if (isGroupAllowedNow && !isUserBlacklisted) {
                    try {
                        // member = await e.bot.pickGroup(groupId).pickMember(targetUid).getInfo(true);
                        member = await e.group.pickMember(targetUid).getInfo(true);
                        // logger.info(`[who_are_you] 获取到当前群用户(${targetUid})的实时信息: ${JSON.stringify(member)}`);
                        isHistorical = false; // 实时数据标记
                    } catch (error) {
                        log.e(`获取当前群用户(${targetUid})的实时信息失败: ${error}`);
                        try {
                            let fallbackMember = e.group.pickMember(targetUid);
                            if (fallbackMember && typeof fallbackMember.then === 'function') fallbackMember = await fallbackMember;
                            const raw = fallbackMember?.info && !fallbackMember?.nickname && !fallbackMember?.card
                                ? fallbackMember.info : fallbackMember;
                            if (raw && (raw.nickname || raw.card)) {
                                // 不要直接持有成员对象：它可能引用 bot/adapter，导致后续 JSON 序列化循环报错
                                member = plainMemberFields(raw);
                                if (!member.user_id) member.user_id = Number(targetUid) || targetUid;
                                isHistorical = false;
                            }
                        } catch (fallbackErr) { }
                    }
                } else {
                    log.m(`KH目标未通过白/黑名单，仅利用历史数据生图。`);
                }
            }

            // 兜底，用历史记录最后一条
            if (!member && currentHistory.length > 0) {
                member = currentHistory[currentHistory.length - 1];
            }

            if (!member) continue;

            // 提问者的时间信息
            let inquirer = { join_time: 0 };
            if (groupId === e.group_id) {
                if (isSelfQuery && !isHistorical) {
                    inquirer = member;
                } else {
                    try {
                        inquirer = await e.bot.pickGroup(groupId).pickMember(e.user_id).getInfo(true);
                    } catch (error) { }
                }
            }

            // 拿到实时数据的，走Update流程检查有没有换头像
            if (!isHistorical) {
                const updateRes = await memberUpdater.processMemberUpdate(member, groupId, gname);
                currentHistory = updateRes.history;
                if (updateRes.updated) {
                    log.i(`已更新群【${gname}】用户(${targetUid})的信息`);
                }
            }

            if (currentHistory.length < 1) continue;

            recordsInEachGroup.push({
                groupId,
                gname,
                member,
                inquirer,
                history: currentHistory
            });
        }

        //如果潜水群就不再发送消息了。
        if (isDivingGroup(e, config)) return true;

        // 3. 组装与发送
        let tempMsgId = null;
        let recallTimer = null;
        if (recordsInEachGroup.length === 0) {
            if (corruptGroups.length > 0) {
                await e.reply(`该用户在 ${corruptGroups.join('、')} 的历史数据损坏，已跳过；请联系机器人主人修复。`);
            } else {
                await e.reply("null~");
            }
            return true;
        } else {
            const totalRecords = recordsInEachGroup.reduce((sum, g) => sum + g.history.length, 0);
            if (recordsInEachGroup.length > 1 || totalRecords > 5) {
                const text = recordsInEachGroup.length <= 1 ? "稍等……" : "让我康康...";
                const res = await e.reply(text);
                if (res && res.message_id) {
                    tempMsgId = res.message_id;
                    recallTimer = setTimeout(async () => {
                        try {
                            if (e.group) await e.group.recallMsg(tempMsgId);
                        } catch (err) {
                            log.e(`撤回提示消息失败: ${err.message}`);
                        }
                    }, 15000);
                }
            }
        }

        let forwardMsgData = [];
        for (const record of recordsInEachGroup) {
            const { groupId, gname, member, inquirer, history } = record;
            try {
                let limit = isFullRender ? 0 : config.maxRenderLength;
                const effectiveScale = capRenderScale(history.length, config.renderScale);
                let img = await renderHistory({
                    e,
                    groupId,
                    gname,
                    member,
                    inquirer,
                    fullHistory: history,
                    renderLimit: limit,
                    showTimeline: true,
                    redis,
                    config: this.config,
                    commonGroupCount,
                    renderScale: effectiveScale
                });
                if (img) {
                    forwardMsgData.push({
                        message: img,
                        nickname: e.bot?.nickname || "历史身份",
                        user_id: e.bot?.uin || 0
                    });
                } else {
                    forwardMsgData.push({
                        message: `群【${gname}】生成图片失败，未返回图片。`,
                        nickname: "系统提示",
                        user_id: e.bot?.uin || 0
                    });
                }
            } catch (error) {
                log.e(`生成群 ${gname} 历史记录时出错: ${error}`);
                forwardMsgData.push({
                    message: `群【${gname}】生成历史图片时遇到错误，已跳过。`,
                    nickname: "系统报错",
                    user_id: e.bot?.uin || 0
                });
            }
        }

        // 大写 KH：把个人发言统计与关系网并入同一个合并转发
        if (isUpperKH) {
            try {
                const extras = await this.buildStatsExtras(e, targetUid);
                for (const img of extras) {
                    forwardMsgData.push({
                        message: img,
                        nickname: e.bot?.nickname || "kh-plugin",
                        user_id: e.bot?.uin || 0
                    });
                }
            } catch (err) {
                log.w('KH 附加统计卡失败', err);
            }
        }

        // 4. 发送结果
        if (forwardMsgData.length == 1) {
            await e.reply(forwardMsgData[0].message);
            // return true;
        } else {
            try {
                const forwardMsg = await e.group.makeForwardMsg(forwardMsgData);
                await e.reply(forwardMsg);
            } catch (fwErr) {
                log.e(`发送详情合并转发失败: ${fwErr}`);
                await e.reply("发送多群详情失败，请查看日志。");
            }
        }
        //发送后，撤回提示消息
        if (tempMsgId && e.group) {
            clearTimeout(recallTimer);
            try {
                await e.group.recallMsg(tempMsgId);
            } catch (err) {
                log.e(`撤回提示消息失败: ${err.message}`);
            }
        }
        return true;

    }

    // KH 附加：当前群的个人发言统计 + 个人关系网（返回图片数组）
    async buildStatsExtras(e, targetUid = e.at) {
        const gid = Number(e.group_id);
        const targetId = Number(targetUid);
        if (!Number.isSafeInteger(gid) || gid <= 0 || !Number.isSafeInteger(targetId) || targetId <= 0) return [];
        const recorder = currentRecorder();
        if (!recorder || recorder.phase !== '就绪' || !recorder.store) return [];
        if (!canQueryMember(e, targetId, config.messageStatsOthersDetail)) return [];
        const groupName = getGroupName(gid);
        const images = [];
        try {
            const statsImage = await renderMemberStatsImage(recorder.store, gid, targetId, { groupName, config });
            if (statsImage) images.push(statsImage);
        } catch (err) { log.w('KH 附加发言统计失败', err); }
        try {
            const limit = Math.min(60, Math.max(3, Number(config.messageStatsRelationMembers) || 15));
            const relationImage = await renderMemberRelationImage(recorder.store, gid, targetId, { limit });
            if (relationImage) images.push(relationImage);
        } catch (err) { log.w('KH 附加关系网失败', err); }
        return images;
    }

}
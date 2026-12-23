/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-12 18:18:58
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-23 16:48:10
 * @FilePath: /kh-plugin/services/history-renderer.js
 * @Description: 历史身份渲染组件
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import fs from 'node:fs';
import path from 'node:path';
import template from 'art-template';
import moment from 'moment';
import puppeteer from '../components/puppeteer.js';
import { templateDir, resolveHeadPath, statsDbPath } from '../components/paths.js';
import { encodeRedisUid } from '../utils/uid-encoder.js';
import { escapeHtml } from '../utils/html.js';
import { getPluginVersion } from '../components/version.js';
import { bodyScale, bundledFontCss } from '../components/render.js';
import cfg from '../../../lib/config/config.js';
import { log } from '../utils/logger.js';

const TIMELINE_WIDTH_PX = 617;


  /**
   * 渲染历史记录图片
   * @param {Event} e - 事件对象
   * @param {string} groupId - 群号
   * @param {string} gname - 群名称
   * @param {Object} member - 成员信息
   * @param {Object} inquirer - 查询者信息
   * @param {Array} fullHistory - 完整历史记录
   * @param {number} [renderLimit=0] - 渲染数量限制，0 表示不限制
   * @param {boolean} [showTimeline=true] - 是否显示时间线
   * @param {Object} redis - Redis客户端
   * @param {Object} config - 配置对象
   * @param {number} [commonGroupCount=1] - 共同群数量（含当前群）
   * @param {number[]|null} [historyIndices=null] - 仅渲染指定下标的记录（按时间正序，下标基于 fullHistory）；被跳过的区间会插入说明条数的系统消息
   * @param {boolean} [includeSystemMessages=true] - 是否包含入群/最后发言/共同群/备注等系统消息
   * @param {string|null} [saveId=null] - 临时 HTML 文件名，缺省为 `${groupId}_${targetUid}`
   */
let sqliteDriver;
/**
 * 读取当前用户在全时间轴上的发言分桶。
 * 只读 message-stats.sqlite；失败时返回 null，渲染层保持无活动底色。
 */
async function loadActivityBins(groupId, userId, fromMs, toMs, bins) {
    const from = Math.floor(Number(fromMs) / 1000);
    const to = Math.floor(Number(toMs) / 1000);
    const duration = to - from;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || duration <= 0 || !bins) return null;
    try {
        sqliteDriver ||= await import('node:sqlite');
        const db = new sqliteDriver.DatabaseSync(statsDbPath, { readOnly: true });
        try {
            const rows = db.prepare(`
                SELECT CAST((occurred_at - ?) * ? / ? AS INTEGER) AS bin, COUNT(*) AS count
                FROM messages
                WHERE group_id = ? AND user_id = ? AND occurred_at >= ? AND occurred_at < ?
                GROUP BY bin
            `).all(from, bins, duration, Number(groupId), Number(userId), from, to);
            const counts = new Array(bins).fill(0);
            for (const row of rows) {
                const index = Math.max(0, Math.min(bins - 1, Number(row.bin) || 0));
                counts[index] += Number(row.count) || 0;
            }
            return counts;
        } finally {
            db.close();
        }
    } catch (err) {
        log.w('读取发言时间分布失败，时间轴按无活动渲染', err);
        return null;
    }
}

/**
 * 把全时间轴分桶映射到某个滑块的局部渐变。
 * 只输出颜色变化的 stop，避免每个像素都写一个 stop。
 */
function activityGradient(bins, leftPx, widthPx) {
    if (!Array.isArray(bins) || !bins.length || widthPx <= 0) return '';
    const max = Math.max(...bins);
    if (!max) return '';
    const stops = [];
    let previous = null;
    for (let x = 0; x < widthPx; x++) {
        const index = Math.max(0, Math.min(bins.length - 1, leftPx + x));
        const count = bins[index];
        const alpha = count ? Math.min(1, 0.12 + 0.78 * Math.sqrt(count / max)) : 0;
        const color = 'rgba(59,130,246,' + alpha.toFixed(3) + ')';
        if (x === 0) {
            stops.push(color + ' 0%');
        } else if (color !== previous) {
            // 必须用同一百分点的两个 stop 形成硬边界；
            // 否则 transparent -> blue 会从 0% 一路插值，整条滑块都会被染色。
            const at = (x / widthPx * 100).toFixed(2) + '%';
            stops.push(previous + ' ' + at);
            stops.push(color + ' ' + at);
        }
        previous = color;
    }
    if (!stops.length) return '';
    stops.push(previous + ' 100%');
    return 'linear-gradient(to right, ' + stops.join(', ') + ')';
}
export async function renderHistory({
    e, groupId, gname, member, inquirer, fullHistory, renderLimit = 0, showTimeline = true,
    redis, config, commonGroupCount = 1, renderScale,
    historyIndices = null, includeSystemMessages = true, saveId = null
}) {

    let processedHistory = [];
    const allHistory = Array.isArray(fullHistory) ? fullHistory : [];
    const customSelection = Array.isArray(historyIndices);
    let entries;
    if (customSelection) {
        const seen = new Set();
        const picked = [];
        for (const raw of historyIndices) {
            const index = Number(raw);
            if (!Number.isInteger(index) || index < 0 || index >= allHistory.length || seen.has(index)) continue;
            seen.add(index);
            picked.push(index);
        }
        picked.sort((a, b) => a - b);
        entries = picked.map(index => ({ index, record: allHistory[index] }));
    } else {
        const sliced = (renderLimit > 0) ? allHistory.slice(-renderLimit) : allHistory;
        const offset = allHistory.length - sliced.length;
        entries = sliced.map((record, i) => ({ index: offset + i, record }));
    }
    if (entries.length === 0) return null;
    const targetUid = member.user_id;

    // 一个默认头像的 base64
    let defaultAvatarBase64 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAABPUlEQVR4Xu3aOw7CIBCE4X/ApnSftblEAoHh0N22sUBLI/EzUhNJ2P08pB/kTezQY61eOQEAAAAAAAAAAOCrAHzS+pr1rU+A3/0A/HeB3wD8DMB+Bb4F8DsA/xH4FcA/Avy7gK8C/O4e+L8DeBfAfyfwK4D/RsDXAQAAAAAAAAAAAAAAAAAAAAAAAI4I8K8K/Ebg1wD/IsBfS/wrwF8B/CeBb8J3kO8G/NsB/y3wTwP+XcDfAPx/Bv4L4J8H/NsB/zbgrwD+bODfBfyrgH8d8G8D/g0BAAAAAAAAAACADwL8L8BfBPgbgX8G+DcB/x7wVwH/FvDPAF8F+DcB/x7wbwP+Y8A/BvynAf8M8EcB/xzwBwH/JODPBvyTgv8k4J8E/BMAAAAAAAAAAADAJwB80vqa9a1PAAAAAAAAAADAP4G/A0N0bmzY5zYyAAAAAElFTkSuQmCC';

    // 计算时间
    const now = moment();

    if (includeSystemMessages) {
        // 一、"进群时间" 消息
        if (member && member.join_time) {
            const targetJoinTime = moment(member.join_time * 1000);
            processedHistory.push({
                content: `该用户于 ${targetJoinTime.format('YYYY年MM月DD日HH点mm分')} 加入本群`,
                isSystemMessage: true
            });
        } else {
            processedHistory.push({
                content: `该用户在本群的身份记录`,
                isSystemMessage: true
            });
        }
    }

    // // 二、"相处时间" 消息 (取最晚进群的个)
    // const laterJoinTime = (inquirer.join_time > member.join_time) ? inquirerJoinTime : targetJoinTime;
    // const timeTogetherSeconds = now.diff(laterJoinTime, 'seconds');
    // const timeTogetherMsg = `你们已经相处了${formatDuration(timeTogetherSeconds)}`;
    // processedHistory.push({
    //     content: timeTogetherMsg,
    //     isSystemMessage: true
    // });


    // 三、"最后发言时间" 消息
    // if (member && member.last_sent_time && Number(groupId) === Number(e.group_id)) {
    if (includeSystemMessages && member && member.last_sent_time) {
        const lastSentTime = moment(member.last_sent_time * 1000);
        processedHistory.push({
            content: `最后发言于 ${lastSentTime.format('YYYY年MM月DD日HH点mm分')}`,
            isSystemMessage: true
        });
    }

    // "共同群" 提示（仅小写kh且有多个共同群时显示）
    if (includeSystemMessages && commonGroupCount > 1) {
        processedHistory.push({
            content: `你们有 ${commonGroupCount} 个已知的共同群`,
            isSystemMessage: true
        });
    }

    // // 四、"禁言解除时间" 消息
    // if (member.shut_up_timestamp != 0) {
    //     const shutUpTimeMsg = `禁言解除于 ${shutUpTime.format('YYYY年MM月DD日HH点mm分')}`;
    //     processedHistory.push({
    //         content: shutUpTimeMsg,
    //         isSystemMessage: true
    //     });
    // }

    // // 五、 "首次记录" 系统消息
    // const firstRecord = history[0];
    // processedHistory.push({
    //     content: `用户马甲首次记录于 ${moment(firstRecord.recordTime).format('YYYY-MM-DD HH:mm')}`,
    //     isSystemMessage: true
    // });

    // 六、遍历所有记录，生成状态快照消息
    // 1. 整体时间跨度（指定下标模式沿用完整历史的时间轴，保证每条记录的条形与完整卡片一致）
    const timelineOriginRecord = customSelection ? allHistory[0] : entries[0].record;
    const firstRecordTime = moment(timelineOriginRecord.recordTime).valueOf();
    const currentTimestamp = now.valueOf();
    const totalDuration = (currentTimestamp - firstRecordTime) || 1;
    const isSingleRecord = entries.length === 1;
    const activityBins = showTimeline
        ? await loadActivityBins(groupId, targetUid, firstRecordTime, currentTimestamp, TIMELINE_WIDTH_PX)
        : null;
    const historyStack = []
    const displayStack = []

    for (let i = 0; i < entries.length; i++) {
        const { index: recordIndex, record } = entries[i];
        if (customSelection) {
            const previousIndex = i > 0 ? entries[i - 1].index : -1;
            const gapBefore = recordIndex - previousIndex - 1;
            if (gapBefore > 0) {
                displayStack.push({
                    content: i > 0
                        ? `中间 ${gapBefore} 条记录未展示`
                        : `前面 ${gapBefore} 条记录未展示`,
                    isSystemMessage: true
                });
            }
        }

        // 获取头像 base64
        let avatarBase64 = defaultAvatarBase64;
        if (record.headtime) {
            const headPicPath = resolveHeadPath(targetUid, record.headtime, groupId);
            if (headPicPath) {
                try {
                    const avatarBuf = fs.readFileSync(headPicPath);
                    avatarBase64 = `data:image/jpeg;base64,${avatarBuf.toString('base64')}`;
                } catch (err) {
                    log.w(`渲染时读取文件失败: ${headPicPath}`, err)
                }
            } else {
                log.w(`渲染时文件丢失: 用户 ${targetUid} 头像 headtime=${record.headtime} (gid=${groupId}) 未找到`);
            }
        }

        // 获取显示昵称 (群名片优先)
        // const displayName = record.card || record.nickname || e.at.toString();
        const displayName = record.card || record.nickname || targetUid.toString();

        // 兼容旧数据
        const recordRole = record.role || 'member';
        const recordTitle = String(record.title || '');
        const safeRecordTitle = escapeHtml(recordTitle);

        let levelText = '';
        if (record.level === undefined || record.level === null) {
            levelText = `LV?`; // 旧数据
        } else {
            levelText = `LV${record.level}`; // 新数据
        }

        let mainText = '';
        // let badgeColor = '#E3E3E3';
        // let badgeTextColor = '#818181';
        let badgeColor = 'rgb(181, 181, 181)';
        let badgeTextColor = '#ffffff';

        if (recordTitle) {
            mainText = recordTitle;
        } else if (recordRole === 'owner') {
            mainText = '群主';
        } else if (recordRole === 'admin') {
            mainText = '管理员';
        }

        if (recordRole === 'owner') {
            // badgeColor = '#FFE3C1'; // 狗群主
            // badgeTextColor = '#FF7B01';
            badgeColor = 'rgb(246, 199, 81)';  // 狗群主
            badgeTextColor = '#ffffff';
        } else if (recordRole === 'admin') {
            // badgeColor = '#CFEFEC'; // 狗管理
            // badgeTextColor = '#1FB19F';
            badgeColor = 'rgb(119, 211, 200)'; // 狗管理
            badgeTextColor = '#ffffff';
        } else if (recordTitle) {
            // badgeColor = '#F3D4FF'; // 紫色 (普通用户有头衔)
            // badgeTextColor = '#AB5DD4';
            badgeColor = 'rgb(201, 153, 251)'; // 紫色 (普通用户有头衔)
            badgeTextColor = '#ffffff';
        }

        const badgeText = mainText ? `${levelText} ${mainText}` : levelText;

        // 2. 时间轴处理
        const currentRecordTime = moment(record.recordTime).valueOf();
        const nextRecord = allHistory[recordIndex + 1];
        const nextRecordTime = nextRecord
            ? moment(nextRecord.recordTime).valueOf()
            : currentTimestamp;

        const TOTAL_WIDTH_PX = TIMELINE_WIDTH_PX; // 与 css 中 timeline-wrapper 的 width 保持一致

        // 计算绝对像素, 四舍五入
        let leftPx = Math.round(((currentRecordTime - firstRecordTime) / totalDuration) * TOTAL_WIDTH_PX);
        let widthPx = Math.round(((nextRecordTime - currentRecordTime) / totalDuration) * TOTAL_WIDTH_PX);

        // 边界与极值
        leftPx = Math.max(0, Math.min(TOTAL_WIDTH_PX, leftPx));
        widthPx = Math.max(0, Math.min(TOTAL_WIDTH_PX - leftPx, widthPx));

        if (widthPx < 2) widthPx = 2; // 最小 2px

        // 构建时间轴
        let timelineHtml = `<div class="timeline-spacer"><div class="timeline-wrapper"><div class="timeline-base"></div>`;
        if (showTimeline) {
            const gradient = activityGradient(activityBins, leftPx, widthPx);
            const activityStyle = gradient ? `;background-image:${gradient}` : '';
            timelineHtml += `<div class="timeline-slider" style="left: ${leftPx}px; width: ${widthPx}px${activityStyle};"></div>`;
        }
        timelineHtml += `</div></div>`;

        // 生成消息内容
        let messageContent = [];
        messageContent.push(`<b>头衔：</b>${safeRecordTitle || '无'}`);
        messageContent.push(`<b>昵称：</b>${escapeHtml(record.nickname || ' ')}`);
        messageContent.push(`<b>群名片：</b>${escapeHtml(record.card || ' ')}`);
        let finalContent = messageContent.join('<br>');
        finalContent += timelineHtml;
        finalContent += `<span class="content-time">${moment(record.recordTime).format('YYYY-MM-DD HH:mm')}</span>`;
        // finalContent += `<span class="record-index">#${i + 1}</span>`;
        finalContent += `<span class="record-index">#${recordIndex + 1}</span>`;


        const historyItem = {
            avatar: avatarBase64,
            nickname: displayName,
            title: recordTitle,
            badgeText: badgeText,
            badgeColor: badgeColor,
            badgeTextColor: badgeTextColor,
            content: finalContent,
            isSystemMessage: false
        };
        historyStack.push(historyItem);
        displayStack.push(historyItem);
    }

    if (customSelection && entries.length > 0) {
        const trailing = allHistory.length - 1 - entries[entries.length - 1].index;
        if (trailing > 0) {
            displayStack.push({
                content: `后面 ${trailing} 条记录未展示`,
                isSystemMessage: true
            });
        }
    }

    const reverseHistoryThreshold = Number.isFinite(
        Number(config.reverseHistoryThreshold)
    )
        ? Math.max(0, Math.floor(Number(config.reverseHistoryThreshold)))
        : 999;

    processedHistory.push(
        ...(historyStack.length > reverseHistoryThreshold
            ? [...displayStack].reverse()
            : displayStack)
    );

    // 七、备注
    if (includeSystemMessages) {
        // const remarkKey = `${config.redisPrefix}:remark:${groupId}:${e.at}`;
        const remarkKey = `${config.redisPrefix}:remark:${groupId}:${encodeRedisUid(targetUid)}`;
        const remarkData = await redis.get(remarkKey);

        if (remarkData) {
            let remarkList = [];
            try {
                remarkList = JSON.parse(remarkData);
            } catch (err) {
                log.w(`读取备注 JSON 失败: ${err}`);
            }

            if (Array.isArray(remarkList)) {
                remarkList.forEach((text, index) => {
                    const label = remarkList.length > 1 ? `备注 ${index + 1}` : `备注`;
                    processedHistory.push({
                        // 醒目标题
                        // content: `<span style="font-weight:bold; color:#ff5722;">【${label}】</span> ${text}`,
                        content: `${label}：${escapeHtml(text)}`,
                        // content: `${text}`,
                        isSystemMessage: true
                    });
                });
            }
        }
    }

    // if (commonGroupCount > 1) {
    //     processedHistory.push({
    //         content: `使用大写KH以查看你们的共同群记录`,
    //         isSystemMessage: true
    //     });
    // }

    // 模板所需的主数据
    log.i(`群名称: ${gname}`);
    const khPluginVersion = getPluginVersion();
    const renderData = {
        history: processedHistory,
        groupName: gname || groupId.toString(),
        bodyScale: bodyScale(renderScale !== undefined ? renderScale : config.renderScale),
        footer: `Created By ${cfg.package.name} v${cfg.package.version} & kh-plugin v${khPluginVersion}`
    };

    // 读取模板并渲染
    const templateContent = fs.readFileSync(path.join(templateDir, 'chat.html'), 'utf-8');
    const html = template.render(templateContent, renderData);

    // 使用 puppeteer 生成图片
    const img = await puppeteer.screenshot('who_are_you', {
        tplFile: path.join(templateDir, 'chat.html'),
        // saveId: `${groupId}_${e.at}`,
        saveId: saveId || `${groupId}_${targetUid}`,
        // 传递渲染数据给模板
        ...renderData,
        khFontCss: bundledFontCss()
    });

    return img;
}
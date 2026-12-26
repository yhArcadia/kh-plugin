/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-07 00:23:33
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-26 18:36:31
 * @FilePath: /kh-plugin/utils/message.js
 * @Description: 为消息添加贴表情回应。
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

import { log } from './logger.js';

function isReactionSuccess(res) {
    if (res === false) return false;
    if (res && typeof res === 'object' && 'retcode' in res) {
        return res.retcode === 0 || res.retcode === 1;
    }
    return true;
}

/** 
 * 贴表情回应（优先使用框架标准接口，降级兼容Milky与旧版OneBotv11）
 * @param {object} e - Yunzai的事件对象
 * @param {number|string} emojiID - 要添加的表情ID
 * 敬礼 = 282；
 * 🎉 = 144；
 * 摊手 = 174；
 * 尴尬 = 10；
 * 茶杯 = 60；
 * ok = 124；
 * no = 123;
 * 报j = 424；
 */
export async function setMsgEmojiLike(e, emojiID) {
    if (!e || emojiID === undefined || emojiID === null) {
        log.w('[setMsgEmojiLike] 调用失败：缺少必要参数 e 或 emojiID。');
        return false;
    }

    const group = e.group || (e.group_id && typeof e.bot?.pickGroup === 'function' ? e.bot.pickGroup(e.group_id) : null);

    try {
        // 1.框架标准群接口
        if (typeof group?.setReaction === 'function') {
            const targetSeq = e.seq ?? e.message_id;
            if (targetSeq === undefined || targetSeq === null || targetSeq === '') {
                log.w('[setMsgEmojiLike] 调用失败：缺少消息序号 seq 或 message_id。');
                return false;
            }
            const res = await group.setReaction(targetSeq, emojiID);
            if (!isReactionSuccess(res)) {
                log.w(`添加表情回应 ${emojiID} 失败 (setReaction 返回失败)。`);
                return false;
            }
            log.i(`已对消息 ${targetSeq} 添加表情回应 ${emojiID}`);
            return true;
        }

        // 2.Milky适配器（仅支持群消息回应）
        if (typeof e.bot?.send_group_message_reaction === 'function') {
            const targetSeq = e.message_seq ?? e.seq ?? e.message_id;
            if (!e.group_id || targetSeq === undefined || targetSeq === null || targetSeq === '') {
                log.w('[setMsgEmojiLike] 调用失败：Milky 适配器缺少 group_id 或 message_seq。');
                return false;
            }
            const res = await e.bot.send_group_message_reaction(e.group_id, targetSeq, String(emojiID), true);
            if (!isReactionSuccess(res)) {
                log.w(`添加表情回应 ${emojiID} 失败 (Milky API 返回异常: ${res?.retcode ?? 'unknown'})。`);
                return false;
            }
            log.i(`已对消息 ${targetSeq} 添加表情回应 ${emojiID}`);
            return true;
        }

        // 3.兼容旧版OneBotv11
        if (typeof e.bot?.sendApi === 'function' && e.message_id !== undefined && e.message_id !== null && e.message_id !== '') {
            const res = await e.bot.sendApi('set_msg_emoji_like', {
                message_id: e.message_id,
                emoji_id: emojiID,
                set: true
            });
            if (!isReactionSuccess(res)) {
                log.w(`添加表情回应 ${emojiID} 失败 (OneBot API 返回异常: ${res?.retcode ?? 'unknown'})。`);
                return false;
            }
            log.i(`已对消息 ${e.message_id} 添加表情回应 ${emojiID}`);
            return true;
        }

        log.w('[setMsgEmojiLike] 当前适配器或消息场景不支持表情回应。');
        return false;
    } catch (emojiErr) {
        log.w(`添加表情回应 ${emojiID} 失败 (API 调用异常): ${emojiErr?.message || emojiErr}`);
        return false;
    }
}

/** 撤回消息 */
export async function recallMessage(e, messageId) {
    try {
        if (e?.bot?.sendApi) {
            await e.bot.sendApi('delete_msg', { message_id: messageId });
            return true;
        }
        if (e?.group?.recallMsg) {
            await e.group.recallMsg(messageId);
            return true;
        }
    } catch (error) {
        log.w(`[recallMessage] 撤回消息失败：${error?.message || error}`);
    }
    return false;
}

/** 从事件中提取被 @ 的用户 ID（不含机器人自身） */
export function mentionedUserId(e) {
    if (e?.at && String(e.at) !== String(e.self_id || '')) return String(e.at);
    const segment = Array.isArray(e?.message)
        ? e.message.find(item =>
            item?.type === 'at' &&
            String(item?.qq || item?.data?.qq || '') !== String(e.self_id || '')
        )
        : null;
    return segment ? String(segment.qq || segment.data?.qq || '') : '';
}
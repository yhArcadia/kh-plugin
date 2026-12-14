/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-14 22:25:15
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 22:28:29
 * @FilePath: /kh-plugin/utils/member-fields.js
 * @Description: 把协议端返回的成员对象收敛成纯字段对象，去掉 bot/group/adapter 等循环引用，供 KH 查询与成员更新安全地记录/序列化（兼容缺少 getInfo 的非 OneBot 协议端）。
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */
export function plainMemberFields(member) {
  if (!member || typeof member !== 'object') return member;
  const out = {};
  for (const [key, value] of Object.entries(member)) {
    if (value == null) continue;
    const type = typeof value;
    if (type === 'string' || type === 'number' || type === 'boolean') out[key] = value;
    else if (Array.isArray(value)) {
      const simple = value.filter(item => ['string', 'number', 'boolean'].includes(typeof item)).slice(0, 20);
      if (simple.length) out[key] = simple;
    }
  }
  return out;
}

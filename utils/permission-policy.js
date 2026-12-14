/*
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-13 18:37:54
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 18:46:36
 * @FilePath: /kh-plugin/utils/permission-policy.js
 * @Description: 权限策略
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
 */

export const OTHER_DETAIL_POLICIES = ['off', 'admin', 'master', 'all'];

export function canQueryMember(e, targetId, policy) {
  if (Number(targetId) === Number(e?.user_id)) return true;
  if (policy === 'all') return true;
  if (policy === 'master') return e?.isMaster === true;
  if (policy === 'admin') {
    return e?.isMaster === true || e?.member?.is_owner === true || e?.member?.is_admin === true ||
      ['owner', 'admin'].includes(e?.sender?.role);
  }
  return false;
}

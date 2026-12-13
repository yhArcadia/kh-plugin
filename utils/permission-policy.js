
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

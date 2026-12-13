/*
 * 机器人账号识别：发言统计 / 关系网 / 排行榜默认不统计这些账号。
 *
 * 号段来源：
 *  - QQ 官方机器人号段（NapCat 扩展接口 get_robot_uin_range 返回、并经本机数据核对）：
 *      3889000000-3889999999
 *      4010000000-4019999999
 *  - 腾讯官方服务号号段（Q群管家、群助手一类，实际数据中均为机器人）：
 *      2854000000-2854999999
 *
 * 后续 #kh拉黑 的手动名单也在这里合并判断。
 */

export const BOT_UIN_RANGES = [
  [3889000000, 3889999999],
  [4010000000, 4019999999],
  [2854000000, 2854999999]
];

export function isBotUin(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) return false;
  return BOT_UIN_RANGES.some(([low, high]) => id >= low && id <= high);
}

// 生成 SQL 过滤片段。列名只来自代码常量，不拼接外部输入。
export function notBotSql(column) {
  const ranges = BOT_UIN_RANGES.map(([low, high]) => column + ' BETWEEN ' + low + ' AND ' + high);
  return 'NOT (' + ranges.join(' OR ') + ')';
}

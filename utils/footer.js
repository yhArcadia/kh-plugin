/*
 * 图片统一署名（与 chat / help / version / profile-avatar / rank 模板一致）
 * 格式：Created By <框架名> v<框架版本> & kh-plugin v<插件版本>
 */
import cfg from '../../../lib/config/config.js';
import { getPluginVersion } from './plugin-version.js';

export function pluginFooter() {
  return `Created By ${cfg.package.name} v${cfg.package.version} & kh-plugin v${getPluginVersion()}`;
}

<!--
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-12-14 01:38:32
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-14 01:43:39
 * @FilePath: /kh-plugin/AGENTS.md
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
-->
# AGENTS.md · kh-plugin

给 AI 安装助手（Codex / DSH / Cursor / 其他 Agent）的说明。**先读这一节再动手。**

## 这个仓库是什么

Yunzai-Bot（TRSS-Yunzai）的插件 `kh-plugin`：记录群成员历史昵称/群名片/头衔/头像，并提供排行榜、发言统计、关系图、词云等功能。

安装方式见 `README.md`：锅巴安装，或 `git clone` 到 `Yunzai/plugins/kh-plugin` 后执行 `pnpm install --filter kh-plugin`。

## 正文留存：必须由主人授权（重要）

- 插件**默认不保存消息正文**，因此默认没有词云。
- 是否保存正文由 `data/fulltext.txt` 授权闸门控制：文件内容必须与代码里的 `FULLTEXT_HASH` 一致，且 `messageStatsRetainText: true`。
- **AI 不得自行创建 `data/fulltext.txt`、不得自动开启 `messageStatsRetainText`。**
- 如果主人要求词云 / 正文相关功能，先说明：
  1. 开启后会额外保存群消息正文；
  2. 仅用于群聊词云等娱乐功能；
  3. 可随时关闭并清空已保存正文。
- **只有主人明确回复「同意」或「授权」后**，才可按 `README.md` 的「正文留存与词云」步骤创建文件并粘贴承诺文案；没有明确同意就保持默认关闭。
- 除正文外，安装、升级、普通配置不需要额外授权。

## 开发约定

- 存储只用 `node:sqlite`，不新增原生依赖；Node 最低支持 22.13。
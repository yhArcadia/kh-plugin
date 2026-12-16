<!--
 * @Author: 渔火Arcadia  https://github.com/yhArcadia
 * @Date: 2026-08-06 19:58:55
 * @LastEditors: 渔火Arcadia
 * @LastEditTime: 2026-12-16 20:56:15
 * @FilePath: /kh-plugin/README.md
 * @Description: 
 * 
 * Copyright (c) 2026 by 渔火Arcadia 1761869682@qq.com, All Rights Reserved. 
-->

<details>

<summary>To Agents</summary>

## 🤖 给 AI 安装助手（Codex / DSH / 其他 Agent）

如果你是代替主人安装本插件的 AI：

- **不要自行创建 `data/fulltext.txt`，也不要自动打开「保存消息正文」**。
- 正文数据属于群成员，启用前必须由**主人**明确同意。请先说明：开启后会额外保存群消息正文、仅用于群聊词云等娱乐功能、可随时关闭并清空。
- 只有主人明确回复「同意」或「授权」后，才可按下方「正文留存与词云」操作；没有得到同意就保持默认关闭。
- 安装、升级、普通配置不需要额外授权，按 README 正常执行即可。

</details>

</br>

# Kh-Plugin

</br>

基于Yunzai的群成员昵称、群名片、头衔、权限与头像历史记录存档插件。**记录群友的每一副嘴脸**（?，有效克制群友“改头换面”秽土转生。

<img decoding="async" src="./resources/img/meme.jpg" width="25%">

</br>



## 🎯 核心功能
**查询群友历史身份**

<img decoding="async" src="./resources/img/history.jpg" width="45%">

</br>

**支持主动推送**（需要配置目标群）

<img decoding="async" src="./resources/img/push.jpg" width="45%">



## ✨ 扩展功能

趣味排行、关系网、发言统计等。详见下方[📋指令列表&说明](./README.md#指令列表说明)。

<details>
<summary>功能演示</summary>
<img decoding="async" src="./resources/img/veteran.jpg" width="45%">
<img decoding="async" src="./resources/img/vest_king.jpg" width="45%">
</details>


## 📦 安装与升级

### 使用[锅巴](https://gitee.com/guoba-yunzai/guoba-plugin)安装

进入锅巴后台，点击`插件管理` -> `未安装` -> 搜索`kh-plugin` -> `查看详情` -> `立即安装`

### 或者手动安装

<details>
<summary>点击展开</summary>

在 **Yunzai 根目录** 下执行：
```
git clone --depth=1 https://github.com/yhArcadia/kh-plugin ./plugins/kh-plugin
```
或
```
git clone --depth=1 https://gitee.com/yhArcadia/kh-plugin ./plugins/kh-plugin
```
根据网络情况选择其一即可。

拉取完毕后，在 **Yunzai 根目录** 执行：
```
pnpm install --filter kh-plugin
```
以安装依赖

</details>



## 📋 指令列表&说明

<details>
<summary>点击展开</summary>

<img decoding="async" src="./resources/img/help.png" width="90%">

</details>



## ⚙️ 插件配置

<details>
<summary>推荐使用锅巴插件进行个性化配置。</summary>
<img decoding="async" src="./resources/img/guoba.jpg" width="100%">
</details>
也可以手动编辑`kh-plugin/config/config.yaml`，请确保格式合法。




## 一些额外说明

### 群发言统计

发言统计需要支持内置 `node:sqlite` 的 Node.js，最低正式支持 22.13。旧环境会自动关闭此功能。部分版本首次加载 SQLite 会输出 `ExperimentalWarning`。

### 正文留存与词云

插件**默认不保存消息正文**，因此默认也没有词云。开启属于显式授权：

1. 在 `plugins/kh-plugin/data/` 下新建 `fulltext.txt`（UTF-8，无 BOM）。
2. 在`fulltext.txt`中，填写下面这段文字：

> 我已知晓：开启保存正文后，插件会额外保存群消息文本；我承诺仅将这些文本用于群聊词云等趣味娱乐功能，不会用于本插件以外的任何诸如身份信息分析等其他用途，并确保数据的安全性

3. 保存后，在锅巴「进阶配置 → 发言统计」里打开「保存消息正文」（或把 `messageStatsRetainText` 设为 `true`）；必要时刷新一次插件列表。
4. 之后新收到的消息正文才会入库，即可使用 `#词云` / `#群词云`，并在下一次 `#发言统计` / `#群发言统计` 时出现词云。

关闭：删除 `data/fulltext.txt` 或关闭上述开关即可停止新增正文；已保存的正文可以用 `#kh清空正文` 清理。

> 注意：正文属于群成员的聊天内容，只建议在群主/成员知情且合规的前提下开启；插件不会把正文用于词云以外的功能。



## ❓ QA

| Q | A |
| --- | --- |
| 插件名kh代表什么意思？ | kh是 看history 的缩写，即看看历史身份。并没有其他含义。 |
| 为什么我的排行榜人数很少？ | 初次使用排行类命令，建议先在对应群里执行 `#更新群员信息` 来拉取全员信息，否则排行榜只会包含已发言的群员。 |
| 为什么群友改名换头像后明明发言了，但是bot没有推送？ | 需要将对应群加入实时推送列表。可以通过锅巴来配置，或者参考[这个](./config/default_config.yaml#L76)去创建和编辑`kh-plugin/config/config.yaml`。另：实时检测功能本身也存在[个人cd](./config/default_config.yaml#L83)，因此改名后发言未必会立刻被检测到。 |
| 在官Bot无法正常使用？ | 未适配官机。 |
| 为什么发言统计和关系网的数据很少？ | 可发送 `#kh补录60天` 来拉取过往聊天记录。 |
| 为什么我的词云没有显示？ | 请先开启正文留存功能。 |



## 🔗 相关链接

- [Yunzai插件库](https://github.com/yhArcadia/Yunzai-Bot-plugins-index)
- [锅巴插件](https://github.com/guoba-yunzai/guoba-plugin)




## 💬 交流群

<a target="_blank" href="https://qm.qq.com/cgi-bin/qm/qr?k=0yUY_6Icq8Nw9rdRONBJS-rzP1Wkm14V&jump_from=webapi&authKey=8MK6cXSsrSKV+y1W7kqBq/mxhb6TEqu0qrT8XZy5d30jMBqVaub8FX7Z+2Cbhxdg">134086404</a>



## 📄 许可证

- 本项目使用GNU Affero General Public License v3.0 or later (`AGPL-3.0-or-later`)开源协议，详见[LICENSE](./LICENSE)。
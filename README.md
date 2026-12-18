<div align="center">
  <img src="assets/webbin_icon_coral.png" width="160" alt="Webbin" />
  <h1>Webbin</h1>
  <p>装在浏览器里的私人稍后读与网页收集箱</p>

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FMuYukk1%2FWebbin)

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-f6821f)](https://workers.cloudflare.com/)
[![Tampermonkey](https://img.shields.io/badge/Tampermonkey-UserScript-00485b)](https://www.tampermonkey.net/)
[![Userscript Version](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fwebbin.arevlx.workers.dev%2Fuserscript.user.js&query=%24.version&prefix=v&label=script)](https://github.com/MuYukk1/webbin)

</div>

## 这是什么工具？

平时上网冲浪经常会遇到这种情况：刷到一篇长文章、或者一个几十分钟的 B 站干货视频，当时没空细看，随手点个收藏，结果进了收藏夹就再也没打开过；又或者过阵子突然想找以前看过的某个观点，却完全想不起来是在哪篇网页或哪个视频里看到的。

**Webbin 就是为了解决这个问题做的小工具。**

它平时只是一个缩在浏览器右下角的 📥 小按钮，不占地方。当你看到想留着的内容时：

1. **点一下就能存起来**：普通网页会自动把排版干净的正文抠出来保存（不怕原网页以后失效或被删）；如果是 B 站视频，可以直接抓取视频的**字幕**和**高赞评论区（含楼中楼）**存成文字，你甚至可以在 UP 主主页按时间段一次性把几十个视频的字幕全抓下来。
2. **默认保存在本机**。无需 CF 账号即可收藏、搜索、分组和导出。扩展和油猴各有一份资料库。
3. **可选连接 Cloudflare 多端同步**。每个 Cloudflare Worker 资料库视为一个独立云端账号，连接后自动同步收藏、分组与删除，未连接时保存在本机的条目也可随时「移入云端」。
4. **选配 AI 总结与对话**。桌面浏览器扩展在独立设置页配置模型；油猴脚本连接 Cloudflare 后在「设置 → AI 模型」配置云端模型，支持文章总结与知识库对话。

---

## 怎么安装和部署？

### 先在本机使用

| 入口 | 安装 | 资料保存在 |
| --- | --- | --- |
| 桌面 Chrome / Edge 浏览器扩展 | 从 [GitHub Releases](https://github.com/MuYukk1/Webbin/releases/latest) 下载 `webbin-browser-extension-v版本号.zip`，按[扩展说明](extension/README.md)解压并加载 | 当前浏览器配置文件中的 IndexedDB |
| 油猴脚本 | 安装 Tampermonkey，从 [GitHub Releases](https://github.com/MuYukk1/Webbin/releases/latest) 下载 `webbin.user.js`，或打开[安装脚本](userscript/webbin.user.js)的 Raw 文件导入 | 当前脚本管理器的 GM 存储 |

同一浏览器一般只安装一种入口，以免出现两个悬浮按钮。登录 B 站后再尝试获取需要登录的字幕。脚本本地模式可在不同网站打开同一份列表。手机端的大批量任务请先小规模试用，油猴管理器自身的存储开销因设备而异。

在悬浮面板的「设置」里，「存储与上传」默认收起，显示条数和估算用量。展开可查看分类用量、重新核算或配置上传。备份导入和导出仍在「本地资料」里。显示值包含收藏、索引和分组的 UTF-8 估算大小。它不能代表可用配额。清理网站或扩展数据、切换配置文件、卸载脚本前请备份。大库会分卷导出，请按提示核对下载数量，恢复时逐卷导入。

### 可选的 Cloudflare 部署

只需本地收藏可以跳过本节。已有 Worker 的用户请沿用原库，按[更新手册](docs/DEPLOY.md)升级。

你只需要先准备好两个免费账号：
- 一个 **GitHub 账号**（用来放代码副本）
- 一个 **Cloudflare 账号**（用来免费运行你的私人后台，直接去 [cloudflare.com](https://www.cloudflare.com/) 注册即可，不需要绑信用卡）

准备好后，按下面两步走，大约 5 分钟就能用上。

### 第一步：一键搭建你的私人后台

点击下面这个橙色按钮，会直接跳转到 Cloudflare 的自动部署向导：

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FMuYukk1%2FWebbin)

打开后跟着页面提示走就行，只需要注意这几个地方：

1. **关联 GitHub**：点击「新建 GitHub 连接」并完成授权。返回向导后选自己的 Git 账号，项目名称保留预填的 `webbin` 即可。如果页面单独显示 **Repository name**，也可以保留预填值。「创建专用 Git 存储库」可以保持勾选，这会把新仓库设为私有。仓库在点「部署」后创建。
2. **设置你的专属密码（重要）**：在页面里往下找 **Worker secrets（或密钥）** 这一栏，你会看到一个叫 `TOKEN` 的输入框。
   - 请自行设置一个**足够复杂的密码**，并记住它或保存在密码管理器里。
   - *说明：这个密码就是你以后进自己收集箱的钥匙，防止别人乱看或乱存你的收集箱。它不是你的账号密码，也不是 AI 的 Key。*
3. **点击部署（Deploy）**：确认 `Build command` 为 `npm run build`，`Deploy command` 为 `npm run deploy`。点击 **Deploy** 后，Cloudflare 会在第 1 步选定的 GitHub 账号下创建仓库副本，再启动构建。
4. **记下你的后台地址**：等它转圈跑完（大概一两分钟），页面上会给你一个类似 `https://webbin.xxxx.workers.dev` 的网址。**把这个网址复制下来**，你的后台就搭好了！
   - *如果没直接看到网址：进入 Cloudflare 的 `webbin` 项目页面后，点顶部导航栏的 **「域」**（或者在「概述」页里点左侧的「域」下拉框 / 右下角的「域名和路由」），就能在 `workers.dev` 下面看到这个网址。*

> 如果授权后只看到「选择已有仓库」列表，请回到此处重新点上方的部署按钮，回到「设置您的应用程序」向导。遇到部署报错可按[详细手册](docs/DEPLOY.md)核对。

---

### 第二步：在浏览器里装插件并连上后台

后台搭好后，我们需要在浏览器里把右下角的 📥 按钮装出来。它是通过浏览器很常用的「篡改猴（Tampermonkey）」扩展来运行的：

1. **先装篡改猴扩展**：去浏览器的扩展商店搜索安装 [Tampermonkey](https://www.tampermonkey.net/)（电脑 Chrome / Edge 商店里都有；安卓手机如果用 Edge 浏览器，也可以直接在扩展里装 Tampermonkey）。
   - *注：装好后如果浏览器提示“需开启开发者模式/运行用户脚本权限”，按篡改猴的提示在扩展管理里把开关打开。*
2. **安装 Webbin 脚本**：
   - 点击浏览器右上角的 Tampermonkey 图标 → 打开「**管理面板**」。
   - 点顶部的「**实用工具**」标签页 → 找到「**从 URL 安装**」输入框。
   - 在里面填上：`你的后台地址/userscript.user.js`
     （比如你第一步拿到的地址是 `https://webbin.abc.workers.dev`，那这里就填 `https://webbin.abc.workers.dev/userscript.user.js`），然后点安装。
3. **连接 Cloudflare 账号**
   - 随便打开一个普通网页（注意浏览器自带的新标签页/设置页是不运行脚本的，随便开个百度或 B 站就行），你会看到网页右下角多了一个 **📥 按钮**。
   - 打开「设置 → 存储与同步 → 配置 Cloudflare」，填入 Worker 根地址（如 `https://webbin.xxxx.workers.dev`，结尾不带 `/userscript.user.js`）与口令。如果此前已在旧版油猴配置过 Worker 地址和口令，升级后会自动复用并接入同步，无需重新填写。
   - 连接后每个 Worker 资料库视为一个独立云端账号：账号内的云端收藏会自动同步索引并直接展示在「已保存」中（正文按需拉取，油猴端保留 20 条 LRU 缓存），新收藏自动归入当前账号并多端同步（含多端删除墓碑与字段级合并）；此前未连云端保存的「仅本机」资料保留小设备图标，可在列表勾选后点「移入云端」或在设置里点「移入当前账号」统一纳入云端账号管理。断开连接或切换账号时，会自动将未上传的离线新收藏转存回本机，并清理所有旧账号本地缓存（绝不碰仅本机资料）。详见 [`docs/SYNC_MODEL.md`](docs/SYNC_MODEL.md)。

---

## 日常怎么用？

- **存单篇网页 / 视频**：看到想存的页面，点右下角 📥 → 点「保存当前页」。
- **批量存网页 / 批量抓 B 站 UP 主字幕**：在面板里点「批量」，可以直接粘贴一堆网址进去；如果你当前正打开某个 B 站 UP 主的个人空间，还可以直接选时间范围（比如最近 30 天、最近一年），一键把这位 UP 主这段时间所有视频的字幕全抓进收集箱。
- **配置 AI 总结与对话**。浏览器扩展使用「设置 → 打开 AI 设置」；油猴脚本连接 Cloudflare 后，在「设置 → AI 模型」展开配置：
  - **API Base**：填你用的 AI 服务商接口地址（比如 DeepSeek 就是 `https://api.deepseek.com/v1`，OpenAI 就是 `https://api.openai.com/v1`）
  - **API Key** 由对应模型服务提供。油猴脚本会将它安全存入你的 Worker KV（前端仅回显掩码），浏览器扩展会保存在本机扩展存储中。请保护好 Worker 口令和浏览器配置文件。
  - 点保存后，点一下「刷新模型列表」，选好你要用的模型再保存，就能在列表里点「总结」，或者去「对话」标签页里向你的收集箱提问了。
- **管理分组**：东西存多了可以建不同的分组（比如“技术文章”、“菜谱”、“待看视频”），在「对话」提问时也可以指定只让 AI 翻某几个分组或某几篇资料。
- **桌面 AI 助手接入（MCP + Skill）**：搭配 Webbin 浏览器扩展，可让 Antigravity、Claude Desktop、Cursor、Codex 等 AI 助手通过本机桥接检索收藏、借浏览器登录态抓取网页与 B 站字幕/评论或运行批量任务，无需把任何 Token 写入 `mcp.json`。详见 [`integrations/mcp/README.md`](integrations/mcp/README.md) 与 [`integrations/skill/SKILL.md`](integrations/skill/SKILL.md)。

---

## 进阶玩法与后续更新

### 以后作者更新了新功能，我怎么升级？

本地脚本直接更新同一份脚本，扩展覆盖原目录并重新加载。升级前导出备份。使用 Worker 的用户请保留原有 Worker 和 KV。

Worker 用户按以下顺序升级。
1. 打开**你自己的 GitHub 仓库** → **Actions → 更新 Webbin → Run workflow**。工作流显示绿勾后，代码已同步。到 Cloudflare 的 **Builds** 确认对应的部署成功，再继续下一步。
2. 油猴脚本平时会自动检查更新；如果想立刻用上新版界面，去 Tampermonkey 管理面板里点一下「检查更新」，或者按安装时的办法重新「从 URL 安装」覆盖一次即可（本地聊天记录和设置不会丢）。

详细说明和老用户迁移办法请看《[部署与更新手册](docs/DEPLOY.md)》。

### 早期电脑归档器（已退役）

`bili-inbox` 是 2026 年 8 月的电脑归档组件，曾负责把网页和 B 站字幕整理为本地 Markdown。该组件已退役。现在可直接从 Webbin 面板导出 Markdown。

---

<details>
<summary><strong>🔧 开发者说明（本地调试与 API 接口文档，普通用户无需查看）</strong></summary>

### 整体架构

```text
油猴面板 → GM 统一库（本机 + 账号空间）───────┐
浏览器扩展 → IndexedDB 统一库（本机 + 账号空间）┴─ 账号同步 & 云端 AI → Worker → KV
```

共享源码位于 `userscript/src/`，编辑面板请改 `entry/panel.js`。根目录构建校验生成的安装脚本，扩展从同一入口单独打包。修改共享模块后，请同时跑两套测试。

### 本地开发

```bash
npm ci
npm run script:build              # 从源码重新生成 userscript/webbin.user.js
npm --prefix extension ci
npm --prefix extension test
npm --prefix extension run build
# 复制 .dev.vars.example 为 .dev.vars，只在 .dev.vars 中填写本地测试用的 TOKEN
npx wrangler dev                  # 启动本地 Worker（使用本地模拟 KV，不影响线上数据）
npm run build                     # 运行完整单元测试套件
```

### HTTP API 列表

除 `/` 与 `/userscript.user.js` 外，所有 `/api/*` 请求均需在 Header 中携带 `x-token: <你的 TOKEN>`：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/sync/info` | 检查同步协议、取得目标库（账号）标识 `library_id` |
| GET | `/api/sync/snapshot?library_id=…` | 返回当前库元数据索引、分组及 30 天内删除墓碑（不含正文） |
| POST | `/api/sync/items` | 使用原 ID 同步一条资料，接收 `{library_id,item,group_name}`，内容冲突返回 409 |
| POST | `/api/sync/patch` | 按字段级时间戳（LWW）合并分组、标题、AI 总结与归档状态 |
| POST | `/api/sync/delete` | 幂等删除云端条目并写入 30 天删除墓碑 |
| POST | `/api/save` | 保存条目 `{url, title, site, type, content, group_id?}` |
| GET | `/api/items` | 获取条目列表（默认不含正文；传 `?full=1` 返回全量内容） |
| GET/DELETE | `/api/item/:id` | 获取单条详情（含正文） / 删除单条 |
| POST | `/api/summarize` | 调用配置的 LLM 对指定条目生成总结 `{id}` |
| POST | `/api/status` | PC 归档脚本回写归档结果 `{id, status, archive, summary}` |
| GET/POST | `/api/settings` | 读取 / 保存 LLM 配置（GET 对 API Key 做掩码回显） |
| POST | `/api/models` | 通过服务端代理拉取 `{api_base}/models` 模型列表 |
| GET/POST | `/api/groups` | 获取分组列表 / 增删改分组（`{action: create\|rename\|delete, id?, name?}`） |
| POST | `/api/group/assign` | 批量移动条目到指定分组 `{ids[≤200], group_id}` |
| GET | `/api/kb/metadata` | 分页读取知识库元数据 `?cursor=&limit=`（单页 ≤40，不含正文） |
| POST | `/api/chat` | 知识库对话代理接口，转发至上游 OpenAI 兼容 `/chat/completions` |

</details>

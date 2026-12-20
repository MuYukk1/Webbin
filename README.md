<div align="center">
  <img src="assets/webbin_icon_coral.png" width="160" alt="Webbin" />
  <h1>Webbin</h1>
  <p>装在浏览器里的私人稍后读、B 站资料收集箱与桌面 AI 知识库</p>

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FMuYukk1%2FWebbin)

[![GitHub Release](https://img.shields.io/github/v/release/MuYukk1/Webbin?label=release)](https://github.com/MuYukk1/Webbin/releases/latest)
[![Browser Extension](https://img.shields.io/badge/Extension-Chrome%20%2F%20Edge-18181b)](extension/README.md)
[![Tampermonkey](https://img.shields.io/badge/Tampermonkey-UserScript-00485b)](https://www.tampermonkey.net/)
[![MCP Ready](https://img.shields.io/badge/MCP-Desktop%20Bridge-2563eb)](integrations/mcp/README.md)

</div>

## 这是什么工具？

平时上网冲浪经常会遇到这种情况：刷到一篇长文章，或者一个几十分钟的 B 站干货视频，当时没空细看，随手点个收藏，结果进了收藏夹就再也没打开过；又或者过阵子想找某个观点，却完全想不起来是在哪篇网页或哪个视频里看到的。

**Webbin 就是为了解决这个问题做的小工具。** 它平时只缩在浏览器角落里变成一个小悬浮球，需要时点开即可完成收藏、检索、AI 问答与桌面 AI 联动：

- **一键保存网页与 B 站内容**：自动提取干净的网页正文（不怕原网页失效）；支持抓取 B 站视频**字幕**与**高赞评论区（含楼中楼）**，也支持批量粘贴网址或在 UP 主空间按时间段批量抓取字幕。
- **本地优先，开箱即用**：无需 Cloudflare 账号即可直接收藏、搜索、分组和导出 Markdown，所有数据默认保存在当前浏览器。
- **可选 Cloudflare 账号同步**：每个 Cloudflare Worker 资料库视为一个独立云端账号，连接后自动同步收藏、分组与删除，本机条目也可随时一键上传纳入多端管理。
- **AI 总结与知识库对话**：支持接入任意 OpenAI 兼容模型，在面板内即可对单篇资料生成总结，或在「对话」页签中按分组/指定条目向收集箱提问。
- **桌面 AI 助手接入（MCP）**：搭配桌面浏览器扩展，可让 Antigravity、Claude Desktop / Claude Code、Cursor、Codex 等 AI 助手通过本机桥接检索收藏或借用浏览器登录态抓取内容，无需将任何密钥写进 `mcp.json`（可选配配套 Skill）。

---

## 浏览器扩展 vs 油猴脚本

Webbin 同时提供**浏览器扩展**与**油猴脚本**两种形态，共享核心采集与面板 UI，日常功能一致，差异如下：

| 功能特性 | 桌面浏览器扩展（推荐） | 油猴脚本（Tampermonkey） |
| --- | --- | --- |
| 适用平台 | 桌面 Chrome / Edge | 桌面浏览器 + 移动端（如安卓 Edge） |
| 本地存储介质 | IndexedDB（容量更大、结构独立） | 脚本管理器 GM 存储 |
| 网页正文 / B 站字幕与评论 / 批量抓取 | ✅ 支持（复用浏览器登录态） | ✅ 支持（复用浏览器登录态） |
| 面板内直配 Cloudflare 多端同步 | ✅ 支持，且**可在后台持续同步** | ✅ 支持（打开面板时自动同步） |
| AI 总结与知识库对话 | ✅ 面板内直配，密钥存本机扩展存储 | ✅ 连云端后面板内直配，密钥存 Worker KV |
| **桌面 MCP 桥接**（可选 Skill） | ✅ **原生支持**（含离线云端兜底） | ❌ 不支持 |
| 面板自由拖动 & 悬浮球大小调节 | ✅ 支持 | ✅ 支持 |
| JSON 备份 / 分卷恢复 & Markdown 导出 | ✅ 支持 | ✅ 支持 |
| 版本更新提醒 | 页脚自动检查 GitHub Releases | 页脚自动检查已连接 Worker 的脚本版本 |

> **选择建议**：桌面端优先安装**浏览器扩展**（容量大、支持后台同步与桌面 MCP）；手机端或不便装解压扩展的场景使用**油猴脚本**。同一浏览器只安装一种入口即可，避免出现两个悬浮球。

---

## 快速开始（本机即用）

无需注册 Cloudflare，安装后立刻可用。

### 方式一：安装浏览器扩展（桌面推荐）

1. 前往 [GitHub Releases](https://github.com/MuYukk1/Webbin/releases/latest) 下载 `webbin-browser-extension-v版本号.zip`，解压到一个准备长期保留的文件夹。
2. 在 Chrome / Edge 打开 `chrome://extensions` 或 `edge://extensions`，开启右上角「**开发者模式**」。
3. 点击「**加载已解压的扩展程序**」，选择包含 `manifest.json` 的目录。
4. 打开任意普通网页，点击角落的 Webbin 悬浮球即可使用（在 `chrome://` 或新标签页点击浏览器工具栏图标会打开备用设置页）。

> 详细说明见 [`extension/README.md`](extension/README.md)。自 `v0.11.1` 起构建包内置固定扩展 ID，后续更新只需将新版压缩包解压覆盖原目录并在扩展管理页点「重新加载」（**不要点移除**），即可保留全部配置与本地资料。

### 方式二：安装油猴脚本（桌面 / 移动端）

1. 在浏览器安装 [Tampermonkey](https://www.tampermonkey.net/)（安卓 Edge 也可在扩展中安装；若提示需开启开发者模式/用户脚本权限，按提示开启）。
2. 从 [GitHub Releases](https://github.com/MuYukk1/Webbin/releases/latest) 下载 `webbin.user.js` 导入，或打开仓库内 [`userscript/webbin.user.js`](userscript/webbin.user.js) 的 Raw 链接直接安装。
   - 如果你已经部署了 Cloudflare Worker，也可以直接在 Tampermonkey「实用工具 → 从 URL 安装」填写 `https://你的Worker地址/userscript.user.js`。

---

## 可选：连接 Cloudflare 多端同步

只在本机使用可跳过本节。需要多设备同步（或油猴端使用云端 AI）时，准备一个免费 GitHub 账号和 Cloudflare 账号，约 5 分钟即可完成部署：

### 第一步：一键部署私人 Worker 后台

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2FMuYukk1%2FWebbin)

1. **关联 GitHub**：授权并选择自己的 GitHub 账号，项目名保留默认的 `webbin`（「创建专用 Git 存储库」可保持勾选）。
2. **设置专属密码 `TOKEN`**：在 **Worker secrets（密钥）** 中填写一个高强度密码并妥善保存。它是访问你个人收集箱的唯一口令，不是 AI 的 API Key。
3. **点击部署（Deploy）**：确认构建命令为 `npm run build`、部署命令为 `npm run deploy`，等待 1～2 分钟完成。
4. **复制 Worker 根地址**：部署完成后记下类似 `https://webbin.xxxx.workers.dev` 的域名（也可在项目「域 / 域名和路由」中查看）。

### 第二步：在浮窗面板内直接连接

1. 打开任意网页的 Webbin 浮窗面板 → 切到「**设置**」→ 展开「**存储与同步**」。
2. 在 **Cloudflare** 表单中填入 Worker 根地址（末尾不带路径）与 `TOKEN`，点击「**连接 Cloudflare**」。
3. 连接后的同步体验类似云端备忘录：
   - **云端条目**会自动拉取索引并出现在「已保存」中（正文点开时按需拉取并缓存），多端增删改自动同步。
   - 此前未联网保存的**本机条目**带有设备小图标，可在「已保存」勾选后点「移入云端」，或在设置里一键「**上传本地条目**」。
   - 断开连接或切换账号时，会自动将未上传的离线新收藏转存回本机，并清理旧账号缓存，绝不影响「仅本机」资料。

> 详细部署排错、老用户升级与同步模型说明见 [`docs/DEPLOY.md`](docs/DEPLOY.md) 与 [`docs/SYNC_MODEL.md`](docs/SYNC_MODEL.md)。

---

## 桌面 AI 助手接入（MCP）

搭配 **Webbin 浏览器扩展**，你可以让 Antigravity、Claude Desktop / Claude Code、Cursor、Codex 等支持 MCP 的 AI 助手直接检索你的收藏，或借用浏览器登录态抓取网页正文、B 站字幕、高赞评论和 UP 主批量投稿。

- **零依赖、一行接入**：通过 `npx -y webbin-mcp` 直接运行（需 Node.js 22+），不用克隆仓库，也无需把任何 Token 或 Cookie 写入 `mcp.json`。
- **单进程、无常驻后台**：MCP 服务与本机桥接合并为单个进程，随 AI 客户端启停，退出即归零；采用 **8 位一次性配对码（5 分钟有效、用后即废、限试 5 次）** 换取双方内部保存的长期设备授权，聊天记录留存也无风险。

### 一句话让 AI 帮你自动配好（推荐）

把下面这段提示词复制发给你的 AI 助手，按它最后输出的一次性 8 位数字配对码填进扩展面板即可：

```text
请帮我接入 Webbin 桌面 MCP（npm 包：webbin-mcp，需 Node.js >= 22）：
1. 在当前 AI 客户端的 MCP 配置文件中添加无密钥配置：
   server 名称为 "webbin"，command 为 "npx"（Windows 如需指定扩展名则用 "npx.cmd"），args 为 ["-y", "webbin-mcp"]（不要在配置中写入任何 Token 或密码）。
2. 先提醒我重载/刷新当前 AI 客户端的 MCP 服务（让客户端正式拉起 webbin-mcp 监听本机端口），随后再帮我运行 `npx -y webbin-mcp --pair`，把输出的 8 位一次性配对码和端口号发给我（5 分钟内有效、使用一次后立即失效）。
3. 我会在 Webbin 浏览器扩展面板的「设置 → 桌面 MCP 桥接」里输入配对码并点击「配对并连接」。
```

> **可选：安装配套 Skill** — 只配 MCP 就已包含全部 14 个工具说明并可直接使用。如果希望 AI 更稳定地遵循“先查已有收藏再重抓、批量前先探数量、长文按游标分段读”等习惯，可额外把 [`integrations/skill/SKILL.md`](integrations/skill/SKILL.md) 放进客户端技能目录（如 `~/.agents/skills/webbin/SKILL.md`）。

<details>
<summary>手动配置步骤（适合自行编辑 mcp.json）</summary>

1. 终端运行 `npx -y webbin-mcp --pair` 获取 8 位一次性配对码（5 分钟有效，用后即废）。
2. 打开任意网页的 Webbin 浏览器扩展浮窗面板 →「**设置 → 桌面 MCP 桥接**」，输入 8 位数字并点击「**配对并连接**」（如需关闭浏览器后也能只读查云端收藏，可按需勾选云端兜底）。
3. 在 AI 客户端的 `mcp.json` / `claude_desktop_config.json` 中添加：

```json
{
  "mcpServers": {
    "webbin": {
      "command": "npx",
      "args": ["-y", "webbin-mcp"]
    }
  }
}
```

维护命令仅保留 3 个：`--pair`（生成一次性配对码）、`--status`（查看连接状态，不输出凭据）、`--revoke`（彻底撤销授权与云端凭据）。详见 [`integrations/mcp/README.md`](integrations/mcp/README.md)。

</details>

---

## 日常使用与个性化设置

- **单页收藏与批量抓取**：点开悬浮球可在「当前页」保存网页正文或 B 站字幕/评论；点「批量」可一次粘贴多条网址或 BV 号，在 B 站 UP 主空间页还能直接按时间段（近 7 天 / 30 天 / 1 年 / 自定义）批量抓取投稿字幕。
- **收藏管理与导出**：「已保存」支持列表 / 卡片双视图、关键词搜索、分组筛选、批量移动/删除，以及一键导出 Markdown。
- **AI 总结与知识库对话**：在「设置 → AI 模型」填写 OpenAI 兼容接口的 `API Base`、`API Key` 并拉取模型列表后，即可在条目详情一键生成总结，或在「对话」页签指定分组/条目提问。
- **自由拖动面板与图标大小**：
  - **面板位置**：直接按住面板顶栏空白区或标题拖动，松手后自动记住位置并在窗口缩放时保持在视口内；也可随时在「设置 → 面板位置」一键恢复「屏幕居中」或「靠右悬浮」。
  - **悬浮图标大小**：在「设置 → 悬浮图标」可随时切换 `极小` / `小` / `标准` / `大` / `超大` 五档尺寸，即时生效；悬浮球本身也支持拖动定位与右键菜单重置位置。
- **数据备份**：在「设置 → 本地资料」可导出完整 JSON 备份（大库自动按 40 MiB 分卷）并支持无损导入合并；深浅色主题自动跟随系统偏好。

---

## 版本升级指南

- **浏览器扩展**：从 [GitHub Releases](https://github.com/MuYukk1/Webbin/releases/latest) 下载新版压缩包，解压覆盖原目录，在扩展管理页点击「重新加载」即可（升级前建议先导出一次备份）。
- **Cloudflare Worker 后台**：打开你自己的 GitHub 仓库 → **Actions → 更新 Webbin → Run workflow**，待同步绿勾且 Cloudflare **Builds** 部署完成后即升级完毕。
- **油猴脚本**：连接 Worker 的脚本会在面板页脚提示新版本，点击即可跳转覆盖更新，或在 Tampermonkey 中点击「检查更新」。

完整排错与迁移步骤请参阅 [`docs/DEPLOY.md`](docs/DEPLOY.md)。

---

<details>
<summary><strong>🔧 开发者说明（架构、本地调试、设计规范与 API 文档）</strong></summary>

### 整体架构

```text
油猴面板 ─────→ GM 统一库（本机 + 账号空间）─────────┐
浏览器扩展 ───→ IndexedDB 统一库（本机 + 账号空间）───┼─→ 账号同步 & 云端 AI → Cloudflare Worker → KV
                 │                                   │
                 └─→ Offscreen WebSocket ←→ 本机 MCP Bridge (127.0.0.1) ←→ 桌面 AI 客户端
```

- 面板与核心共享源码位于 `userscript/src/`（入口：`userscript/src/entry/panel.js`），UI 视觉规范见 [`docs/UI_DESIGN.md`](docs/UI_DESIGN.md)。
- 修改共享源码后，需重新构建油猴脚本与浏览器扩展，并同时运行主仓、扩展与 MCP 测试套件。

### 本地开发与测试

```bash
npm ci
npm run script:build                                    # 从源码生成 userscript/webbin.user.js
npm run build                                           # 运行完整主仓测试与脚本一致性校验
npm --prefix extension ci
npm --prefix extension test                             # 扩展本地存储与升级测试
npm --prefix extension run build                        # 构建解压版扩展与 Release ZIP 包
node --test integrations/mcp/test/mcp-bridge.test.mjs   # 桌面 MCP 桥接集成测试
# 本地调试 Worker：复制 .dev.vars.example 为 .dev.vars 并填入测试 TOKEN
npx wrangler dev
```

### HTTP API 列表

除 `/` 与 `/userscript.user.js` 外，所有 `/api/*` 请求均需在 Header 中携带 `x-token: <你的 TOKEN>`：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/sync/info` | 检查同步协议、取得目标库（账号）标识 `library_id` |
| GET | `/api/sync/snapshot?library_id=…` | 返回当前库元数据索引、分组及 30 天内删除墓碑（不含正文） |
| POST | `/api/sync/items` | 使用原 ID 同步一条资料，接收 `{library_id, item, group_name}`，内容冲突返回 409 |
| POST | `/api/sync/patch` | 按字段级时间戳（LWW）合并分组、标题、AI 总结等元数据 |
| POST | `/api/sync/delete` | 幂等删除云端条目并写入 30 天删除墓碑 |
| POST | `/api/save` | 保存条目 `{url, title, site, type, content, kind?, group_id?}` |
| GET | `/api/items` | 获取条目列表（默认不含正文，含有限摘要预览；传 `?full=1` 返回全量内容） |
| GET/DELETE | `/api/item/:id` | 获取单条详情（含正文） / 删除单条 |
| POST | `/api/summarize` | 调用配置的 LLM 对指定条目生成总结 `{id}` |
| GET/POST | `/api/settings` | 读取 / 保存 LLM 配置（GET 对 API Key 做掩码回显） |
| POST | `/api/models` | 通过服务端代理拉取 `{api_base}/models` 模型列表 |
| GET/POST | `/api/groups` | 获取分组列表 / 增删改分组（`{action: create\|rename\|delete, id?, name?}`） |
| POST | `/api/group/assign` | 批量移动条目到指定分组 `{ids[≤200], group_id}` |
| GET | `/api/kb/metadata` | 分页读取知识库元数据 `?cursor=&limit=`（单页 ≤40，不含正文） |
| POST | `/api/chat` | 知识库对话代理接口，转发至上游 OpenAI 兼容 `/chat/completions` |

</details>

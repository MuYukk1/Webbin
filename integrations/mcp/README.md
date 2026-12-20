# webbin-mcp

Webbin 桌面浏览器扩展的零依赖本地 MCP 桥接（需 Node.js 22+），让支持 MCP 的桌面 AI 助手（Antigravity、Claude Desktop / Claude Code、Cursor、Codex 等）安全调用 Webbin：

- 检索和分段阅读已保存的网页、B 站字幕与评论
- 借用浏览器当前登录态抓取网页正文、B 站视频信息、字幕、热门评论和 UP 主投稿
- 启动、查询、取消和分页读取异步批量抓取任务
- **零依赖、无密钥**：无需将任何 Token 写进 `mcp.json` 或暴露给 AI 模型
- **单进程、无常驻后台**：MCP 服务与本机 WebSocket 桥接合并为同一进程，随 AI 客户端关闭立即退出；采用 **8 位一次性配对码（5 分钟有效、单次消费、限试 5 次）** 换取内部长期设备授权

## 快速配置

### 方式 A：复制提示词让 AI 自动配置（推荐）

直接把下面这段提示词发给你的 AI 助手，最后把 8 位一次性配对码填入 Webbin 扩展面板即可：

```text
请帮我接入 Webbin 桌面 MCP（npm 包：webbin-mcp，需 Node.js >= 22）：
1. 在当前 AI 客户端的 MCP 配置文件中添加无密钥配置：
   server 名称为 "webbin"，command 为 "npx"（Windows 如需指定扩展名则用 "npx.cmd"），args 为 ["-y", "webbin-mcp"]（不要在配置中写入任何 Token 或密码）。
2. 先提醒我重载/刷新当前 AI 客户端的 MCP 服务（让客户端正式拉起 webbin-mcp 监听本机端口），随后再帮我运行 `npx -y webbin-mcp --pair`，把输出的 8 位一次性配对码和端口号发给我（5 分钟内有效、使用一次后立即失效）。
3. 我会在 Webbin 浏览器扩展面板的「设置 → 桌面 MCP 桥接」里输入配对码并点击「配对并连接」。
```

### 方式 B：手动配置（3 步）

#### 1. 生成一次性配对码

```bash
npx -y webbin-mcp --pair
```

会生成一枚 8 位数字一次性配对码（5 分钟有效，成功配对后立即作废，双方自动在内部交换长期设备凭据）。

全部维护命令：
- `npx -y webbin-mcp --pair`：生成 5 分钟有效的一次性 8 位配对码
- `npx -y webbin-mcp --status`：查看桥接与扩展连接状态（绝不输出任何凭据）
- `npx -y webbin-mcp --revoke`：断开扩展连接、撤销设备授权并清除本机云端兜底凭据

#### 2. 在浏览器扩展中开启桥接

1. 打开任意网页的 Webbin 浮窗面板，切到「**设置**」页签，展开「**桌面 MCP 桥接**」（也可在扩展独立设置页配置）。
2. 勾选「开启桌面 MCP 桥接」，粘贴第 1 步生成的配对码，点「**保存并连接**」。
3. （可选）如果希望**关闭浏览器后也能让 AI 只读查询 Cloudflare 云端收藏**，勾选「允许关闭浏览器后由本机 MCP 只读查询云端收藏」。取消勾选或点「撤销授权」会立刻清除本机缓存的云端凭据。

#### 3. 在 AI 客户端配置 MCP

在你的 MCP 配置文件（如 `mcp.json` / `claude_desktop_config.json`）里加入：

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

（配置文件里**不需要放任何密码、Token 或 Worker 地址**。）

> **可选：安装配套 Skill** — 只配 MCP 即已包含全部工具说明并可直接使用。如需进一步规范 AI“先查库、控预算、分段读正文”的调用习惯，可将仓库中的 [SKILL.md](https://github.com/MuYukk1/Webbin/blob/main/integrations/skill/SKILL.md) 复制或链接到客户端技能目录（例如 `~/.agents/skills/webbin/SKILL.md`）。

## 安全说明

- 桥接服务**仅监听 `127.0.0.1`**，不对外网或局域网暴露。
- WebSocket 握手校验 `Origin`（拒绝所有普通 `http://` / `https://` 网页连接），并通过恒定时间比对校验配对码。
- 所有凭据只保存在本机 `~/.webbin/mcp-bridge.json` 与浏览器扩展存储中，不进入 Git、不写进 `mcp.json`，且绝不返回给 AI 模型。
- 抓取类工具默认**只读不入库**（`save: false`），只有明确要求保存时才写入收藏库。

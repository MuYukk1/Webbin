# Webbin 桌面 MCP 桥接（P6）

让支持 MCP 的桌面 AI 助手（Antigravity、Claude Desktop、Cursor、Codex 等）安全调用 Webbin 浏览器扩展：

- 检索和分段阅读已保存的网页、B 站字幕与评论
- 借用浏览器当前登录态抓取网页正文、B 站视频信息、字幕、热门评论和 UP 主投稿
- 启动、查询、取消和分页读取异步批量抓取任务
- 零依赖（仅需 Node.js 22+），**无需将任何 Token 写进 `mcp.json` 或暴露给 AI 模型**

## 快速配置（2 分钟）

### 1. 获取本机配对码

在仓库根目录运行：

```bash
node integrations/mcp/server.mjs --pair
```

首次运行会自动在 `~/.webbin/mcp-bridge.json` 生成一把本机随机配对码并启动 `127.0.0.1:21891` 桥接服务。

> 需要重置配对码时运行：`node integrations/mcp/server.mjs --rotate`
> 如需在浏览器关闭时立即清除本机云端兜底凭据：`node integrations/mcp/server.mjs --clear-cloud`（或 `--revoke` 同时作废配对码）

### 2. 在浏览器扩展中开启桥接

1. 打开 Webbin 浏览器扩展设置页（点击浏览器工具栏的 Webbin 图标 → 设置 → 打开 AI 设置，或直接在扩展详情打开设置页）。
2. 滚到底部「**桌面 MCP 桥接**」卡片。
3. 勾选「开启桌面 MCP 桥接」，粘贴第 1 步生成的配对码，点「**保存并连接**」。
4. （可选）如果希望**关闭浏览器后也能让 AI 只读查询 Cloudflare 云端收藏**，勾选「允许关闭浏览器后由本机 MCP 只读查询云端收藏」。取消勾选或点「撤销授权」会立刻清除本机缓存的云端凭据。

### 3. 在 AI 客户端里添加一条无密钥 MCP 命令

在你的 MCP 配置文件（如 `mcp.json` / `claude_desktop_config.json`）里加入：

```json
{
  "mcpServers": {
    "webbin": {
      "command": "node",
      "args": ["D:/Project/Apps/Webbin/webbin/integrations/mcp/server.mjs"]
    }
  }
}
```

（把路径换成你本机 `Webbin` 仓库的实际路径；配置文件里**不需要放任何密码、Token 或 Worker 地址**。）

### 4. 可选：安装配套 Skill

把 [integrations/skill/SKILL.md](../skill/SKILL.md) 复制或链接到你的 AI 客户端技能目录（例如 `~/.agents/skills/webbin/SKILL.md`），AI 就会自动按最佳实践先查库、控预算、分段读正文。

## 安全说明

- 桥接服务**仅监听 `127.0.0.1`**，不对外网或局域网暴露。
- WebSocket 握手校验 `Origin`（拒绝所有普通 `http://` / `https://` 网页连接），并通过恒定时间比对校验配对码。
- 所有凭据只保存在本机 `~/.webbin/mcp-bridge.json` 与浏览器扩展存储中，不进入 Git、不写进 `mcp.json`，且绝不返回给 AI 模型。
- 抓取类工具默认**只读不入库**（`save: false`），只有明确要求保存时才写入收藏库。

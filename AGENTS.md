# Webbin 仓库协作与开发指引（AGENTS）

本仓库包含 Webbin 的 Cloudflare Worker 后端（`index.js`）、油猴脚本源码与产物（`userscript/`）以及桌面本地扩展（`extension/`）。

---

## 1. UI 与设计规范（强制前置阅读）

**凡涉及任何 UI、CSS、布局、组件、设置页或视觉调整的任务，开工前必须先完整阅读：**

1. [`docs/UI_DESIGN.md`](docs/UI_DESIGN.md) —— 现行权威 UI 设计规范（StashDock 体系、精确 Tokens、组件契约与防漂移红线）
2. [`dev/stashdock-demo.html`](dev/stashdock-demo.html) —— 视觉与动效参考原型（做较大幅度 UI 改动时对照查看）

### 必须牢记的 UI 硬红线

- **StashDock 是冷中性灰白 / 深炭黑 + 黑白高对比主胶囊 + 同心圆角 Bento 卡片体系，不是“珊瑚色/暖米色”风格。** 珊瑚色仅属于应用图标（`assets/webbin_icon_coral.png`）。
- **样式复用与隔离**：面板内新增样式必须限定在 `[data-wi-ui]` 下，复用 `panel.js` 注入的 `--wi-*` 变量与 `mkBtn()` / `bento()` / `mkTrack()` 原语，**禁止用 `!important` 覆盖 `mkBtn()` 的配色、阴影或桌面端高度**。
- **触屏热区不污染桌面**：桌面端保持约 `30px` 紧凑胶囊按钮；`min-height: 44px` 按钮热区仅放在 `@media (pointer: coarse)`（及折叠行 `summary`）。
- **DOM 桩兼容**：面板公共路径使用 `el.className` 而非 `el.classList`（`test/chat-loop.test.mjs` 的 DOM 桩未实现 `classList`）；SVG 统一经 `svgIcon()` 创建；全程禁止 `innerHTML`。
- **委派子代理与验收**：向任何子代理委派 UI 任务时，必须将 `docs/UI_DESIGN.md` 与 `dev/stashdock-demo.html` 列入必读输入，禁止口头转述配色；完成后除跑通全部单测外，**必须进行实机截图并与现有 Tab / 原型并排做视觉对照验收**（覆盖浅色、深色、展开态、390px 窄屏）。

---

## 2. 源码构建与常用命令

- 修改 `userscript/src/` 后，必须重新生成独立油猴发布文件：
  ```powershell
  npm run script:build
  ```
- 运行完整检查与测试（脚本产物一致性校验 + 全套 Worker / 脚本 / 本地库 / 更新器单测）：
  ```powershell
  npm run build
  ```
- 构建并测试桌面扩展：
  ```powershell
  npm --prefix extension test
  npm --prefix extension run build
  ```
- 若新增或删除受控目录（`userscript/`、`test/`、`assets/`、`dev/`、`docs/`、`scripts/`）中的文件，正式提交前暂存后执行：
  ```powershell
  npm run manifest
  ```
- 未经用户明确要求，不要自动 `git commit`、`git push` 或执行生产 `wrangler deploy`。

# Webbin UI 设计体系与开发规范（StashDock）

> **适用范围**：油猴脚本面板（`userscript/src/`）、桌面浏览器扩展面板与独立设置页（`extension/`）、以及所有后续新增的页面、弹窗、折叠区和独立组件。  
> **生效状态**：**现行权威规范**（自 `v0.9.5` 定型，`v0.10.0` 扩展至本地模式与独立设置页）。历史交接单 `HANDOFF_UI_STASHDOCK.md` 仅作背景归档，一切实现以本文档与源码基准为准。

---

## 1. 风格定调与严禁偏离红线

Webbin 的界面采用 **StashDock Soft Minimalism / Tactile Pill UI** 风格，核心特征为：

1. **冷中性三层表面**：面板底色（`bg`）< 卡片 / 凹槽轨（`card` / `bg2`）< 纯白 / 深灰浮起控件（`surface`），通过克制的明度差和细描边建立层级，而不是靠高饱和底色堆砌。
2. **黑白高对比主胶囊（Primary CTA）**：浅色模式为深炭黑底白字（`#18181b` / `#ffffff`），深色模式为亮白底炭黑字（`#f3f4f6` / `#111215`）。
3. **全胶囊控件 + 同心圆角 Bento 卡片**：所有按钮、分段滑轨、徽章、搜索框均为 `border-radius: 9999px`；面板、卡片与内嵌槽严格遵守同心圆角阶梯。
4. **单色圆头线性 SVG 图标**：使用 `svgIcon()`（Lucide 风格，`stroke-width: 1.85`），避免杂乱 Emoji。

> **重要澄清（防止误读）**：  
> `assets/webbin_icon_coral.png` **仅是应用图标与悬浮球贴图**。**Webbin 的 UI 不是“珊瑚色风格”，也不是“暖米色 / 暖褐色风格”！** 任何把 StashDock 描述或实现为珊瑚粉按钮、暖米色卡片的做法均属于严重设计漂移。

### 严禁偏离对照表（Do vs Don't）

| 设计项 | 正确规范（Do） | 严禁做法（Don't） |
| :--- | :--- | :--- |
| **卡片与容器底色** | 冷中性灰白（`#fbfbfa` / `#f3f3f0`）与深炭黑（`#16171b` / `#1c1e24`） | ❌ 暖米色、暖棕褐底色或暖灰边框（如 `#fffdf9`、`#1e1d1c`、`#e8e0d7`） |
| **主操作按钮（Primary CTA）** | 黑白高对比实心胶囊（浅色 `#18181b` 白字；深色 `#f3f4f6` 深字） | ❌ 淡粉/珊瑚色/褐红底色覆盖主按钮（如 `#f9e8e2`、`#392724`、`#963d30`、`#ffb6a7`） |
| **桌面端按钮高度与阴影** | 紧凑胶囊（`padding: 5px 12px`，高约 `30px`），保留 `pillShadow` 微浮起 | ❌ 在桌面端强制 `min-height: 44px` 或 `box-shadow: none !important`（`44px` 触屏热区仅限 `@media (pointer: coarse)` 与折叠行 `summary`） |
| **标题与版式层级** | 紧凑标题（`13px`–`14px`）+ Bento 卡片（`18px` 圆角）与同心内槽（`11px`–`13px`） | ❌ 在 `540px` 面板内放 `20px` 网页大标题，或在折叠区内部叠出双重横线与重复标题 |
| **样式复用与覆盖** | 复用 `panel.js` 的 `C` / `--wi-*` 变量与 `mkBtn()`，样式全部限定在 `[data-wi-ui]` 下 | ❌ 在外部 CSS 里用 `!important` 覆盖 `mkBtn()` 的配色、高度或阴影；裸写 `h2/h3/p/ul` 导致宿主网页样式污染 |
| **深浅色联动** | 面板内样式通过 `--wi-*` 读取 `C`（同时保留 `@media (prefers-color-scheme: dark)` 兜底）；独立页面声明 `<meta name="color-scheme" content="light dark">` | ❌ 脱离 `C` 单独写死另一套色板，导致主题切换或 `preview.html?theme=...` 预览时内外割裂 |

---

## 2. 权威参考源（Source of Truth）

任何新增或改造界面的任务，必须以以下文件为唯一参照，**禁止以局部偏离样式作为模板继续复制**：

- **核心调色板与组件原语**：`userscript/src/entry/panel.js`（`C` 调色板、`--wi-*` 变量注入、`bento()`、`mkBtn()`、`mkTrack()`、`mkSegBtn()`、`paintSegBtn()`、`mkInput()`、`svgIcon()`）
- **本地面板共享样式**：`userscript/src/ui/local.css`
- **交互与视觉原型**：`dev/stashdock-demo.html`（可在浏览器直接打开对照深浅色与动效细节）
- **扩展独立设置页**：`extension/settings.html`、`extension/settings.css`

---

## 3. Design Tokens（精确数值）

### 3.1 颜色系统（`panel.js` 的 `C` 与 `[data-wi-ui]` CSS 变量）

| 语义用途 | JS Token | CSS 变量 | Light（浅色） | Dark（深色） |
| :--- | :--- | :--- | :--- | :--- |
| 面板画布底 | `C.bg` | `--wi-bg` | `#fbfbfa` | `#16171b` |
| 凹槽轨 / 输入框 / 内嵌槽 | `C.bg2` | `--wi-bg2` | `#efefec` | `#202228` |
| 悬浮加深槽 | `C.bg3` | `--wi-bg3` | `#e6e6e2` | `#282b33` |
| Bento 卡片底 | `C.card` | `--wi-card` | `#f3f3f0` | `#1c1e24` |
| 卡片悬停底 | `C.cardHover` | `--wi-card-hover` | `#ecece8` | `#22252d` |
| 浮起纯白/深灰控件 | `C.surface` | `--wi-surface` | `#ffffff` | `#262932` |
| 主文字 | `C.text` | `--wi-text` | `#18181b` | `#f3f4f6` |
| 次文字 | `C.sub` | `--wi-sub` | `#68686f` | `#9ca3af` |
| 弱提示 / 辅助说明 | `C.muted` | `--wi-muted` | `#94949c` | `#6b7280` |
| 主按钮 CTA 底色 | `C.primaryBg` | `--wi-primary-bg` | `#18181b` | `#f3f4f6` |
| 主按钮 CTA 文字色 | `C.primaryFg` | `--wi-primary-fg` | `#ffffff` | `#111215` |
| 品牌高亮（仅焦点环 / 链接 / 运行态） | `C.accent` | `--wi-accent` | `#3b6ff5` | `#5b8def` |
| 品牌柔和底 | `C.accentSoft` | `--wi-accent-soft` | `rgba(59,111,245,0.12)` | `rgba(91,141,239,0.12)` |
| 常规细边框 | `C.border` | `--wi-border` | `rgba(24,24,27,0.08)` | `rgba(255,255,255,0.08)` |
| 强调边框（按钮 / 浮层） | `C.borderStrong` | `--wi-border-strong` | `rgba(24,24,27,0.14)` | `rgba(255,255,255,0.15)` |
| 成功 / 已连接 / 本机存储 | `C.ok` / `C.okSoft` | `--wi-ok` / `--wi-ok-soft` | `#299764` / `rgba(41,151,100,0.14)` | `#3dd68c` / `rgba(61,214,140,0.14)` |
| 危险 / 错误 / 断开 | `C.danger` / `C.dangerSoft` | `--wi-danger` / `--wi-danger-soft` | `#e5484d` / `rgba(229,72,77,0.14)` | `#f2555a` / `rgba(242,85,90,0.14)` |

> 扩展独立页面（如 `extension/settings.html`）的页面背景使用 `--page: #f5f5f3`（Light）/ `#0f1012`（Dark），卡片与按钮完全沿用上表色值。

### 3.2 阴影层级

- **胶囊微阴影（`pillShadow`）**：
  - Light：`0 1px 3px rgba(0,0,0,0.08), 0 1px 2px rgba(0,0,0,0.04)`
  - Dark：`0 2px 6px rgba(0,0,0,0.38), 0 1px 2px rgba(0,0,0,0.24)`
- **卡片默认阴影（`cardShadow`）**：
  - Light：`0 2px 6px rgba(0,0,0,0.03), 0 1px 2px rgba(0,0,0,0.02)`
  - Dark：`0 2px 8px rgba(0,0,0,0.24)`
- **卡片悬停 / 浮动坞阴影（`cardShadowHover`）**：
  - Light：`0 8px 20px rgba(0,0,0,0.06), 0 2px 6px rgba(0,0,0,0.04)`
  - Dark：`0 10px 24px rgba(0,0,0,0.4), 0 4px 10px rgba(0,0,0,0.24)`
- **面板外壳阴影（`panelShadow`）**：
  - Light：`0 20px 52px rgba(0,0,0,0.14), 0 4px 14px rgba(0,0,0,0.05)`
  - Dark：`0 24px 64px rgba(0,0,0,0.58), 0 4px 16px rgba(0,0,0,0.35)`

### 3.3 同心圆角与字号阶梯

- **圆角**：
  - 面板外壳：`22px`
  - Bento 卡片：`18px`
  - 内嵌 Well / 折叠展开槽：`11px`–`13px`（遵循 $R_{\text{inner}} \approx R_{\text{outer}} - \text{padding}$）
  - 普通输入框 / 下拉框：`12px`
  - 内嵌小条目卡片（如分类用量行）：`9px`
  - 按钮、分段滑轨、状态徽章、搜索框、复选框：`9999px`
- **面板内字号**：
  - 顶栏品牌名：`14px / 700`
  - 区块/卡片标题：`13px`–`13.5px / 600`
  - 正文与输入：`13px`
  - 胶囊按钮与分段标签：`12px / 500`（主按钮或激活态 `600`）
  - 副标题、徽章与元数据：`11px`–`11.5px`（数字列使用 `font-variant-numeric: tabular-nums`）

---

## 4. 组件与布局工程规范

1. **全局外壳与顶栏（`buildPanel`）**
   - 面板固定紧凑尺寸：`width: min(94vw, 540px)`、`height: min(84vh, 640px)`，支持 `屏幕居中` / `靠右悬浮`（键 `panel_pos`）。
   - 顶栏左侧统一为 `24×24px` 圆角方块 `[W]` 徽标（`C.primaryBg` / `C.primaryFg`）+ `Webbin` 标题（本地模式下右侧附紧凑 `本地` 胶囊标签）；右侧为 4 项分段滑轨 `[当前页 | 已保存 | 对话 | 设置]`。
   - 窄屏（`<= 440px`）自动将顶栏换行为两行并隐藏底栏位置提示，且必须同时覆盖**扩展模式与油猴本地模式**。
2. **按钮、分段器与触屏适配**
   - 统一调用 `mkBtn()`、`mkTrack()`、`mkSegBtn()`、`paintSegBtn()`。
   - 危险操作在本地设置区使用柔和红底胶囊（`.wi-local-danger`：`var(--local-danger-soft)` + `var(--local-danger)`），避免刺眼细红线大框。
   - 桌面端保持 `~30px` 紧凑胶囊高度；触屏 `44px` 最小热区写在 `@media (pointer: coarse)` 中，不污染桌面视觉。
3. **折叠面板（`<details>` / `<summary>`）**
   - 折叠图标通过 `summary::before` 绘制在标题左侧，关闭态 `-45deg`、展开态 `45deg`，过渡动画仅在 `@media (prefers-reduced-motion: no-preference)` 下启用。
   - 右侧元数据（如 `2 条 · 3.1 KB · 已连接`）放在柔和圆角胶囊中，与左标题形成清晰主次。
   - 展开内容放在同心圆角内槽（`border-radius: 13px; background: var(--wi-bg2)`）中；若内部嵌套 `renderGroupManager()`，必须传 `{ compact: true }`，避免出现双重分割线与重复标题。
4. **双列网格与特殊 Tab 留白**
   - 「已保存」默认双列 Grid（`repeat(2, minmax(0, 1fr))`）；任何不属于卡片网格项的元素（展开详情、空态提示、`加载更多` 按钮）必须声明 `grid-column: 1 / -1`。
   - `switchTab("chat")` 会将 `body` 的 `padding` 清零以交由消息区独立滚动；任何提前返回提示卡的分支（如油猴本地模式提示）必须外包 `padding: 14px` 容器，避免卡片紧贴面板边缘。
5. **动效、无障碍与安全**
   - 悬停/按压位移与缩放统一使用独立变换属性 `translate` / `scale` / `rotate`，基态声明 `translate: 0px 0px; scale: 1; rotate: 0deg;`。
   - 尊重 `prefers-reduced-motion: reduce` 与 `prefers-reduced-transparency: reduce`。
   - 全程 CSP 安全：严禁 `innerHTML`，外部字符串必须走 `createTextNode` / `textContent`。
   - 扩展独立页（`extension/settings.html`）必须声明 `<meta name="color-scheme" content="light dark">` 与 `:root { color-scheme: light dark; }`。

---

## 5. 测试桩与兼容性约束

仓库中的 Node 测试通过轻量 DOM 桩（`test/button-pos.domstub.mjs`、`test/chat-loop.test.mjs`、`test/storage-panel.test.mjs`）直接驱动真实源码：

- **禁止在面板公共路径依赖 `el.classList`**：`test/chat-loop.test.mjs` 的迷你 DOM 桩未实现 `classList`，请使用 `el.className = ...` 或 `el.className += ...`。
- **SVG 创建必须走 `svgIcon()`**：内部已防御 `document.createElementNS` 缺失，且不含文本节点，避免污染 `button.textContent`。
- **关键拓扑与类名契约**（重构不可破坏）：
  - `panel` 固定三段子元素 `[header, body, footer]`，`tabs` 内恰好 4 个 `<button>`（`当前页` / `已保存` / `对话` / `设置`）。
  - `storage-panel` 根节点为 `<details class="wi-storage-panel">`，挂载在 `.wi-local-surface` 内，展开区为 `.wi-sp-body`，主操作按钮保留 `wi-btn wi-local-primary` 类名。
  - `local.css` 需保留 `prefers-color-scheme: dark`、`min-height: 44px`（位于 `summary` 及 `@media (pointer: coarse)`）和 `prefers-reduced-motion: reduce`。

---

## 6. 委派子代理与视觉验收硬规程

为防止再次出现“功能测试全绿、但视觉已经跑偏”的情况，所有涉及 UI 的改动（无论主代理还是子代理）必须遵守以下流程：

1. **委派前必传文档**：
   - 给任何前端/UI 子代理派活时，**必须明确要求先阅读 `docs/UI_DESIGN.md` 与 `dev/stashdock-demo.html`**。
   - **禁止凭记忆口头概括配色或风格**（尤其禁止把图标色当成界面主题色）。
2. **禁止局部覆写破坏一致性**：
   - 新增 CSS 必须基于 `--wi-*` 变量与 StashDock 既有原语扩展；提交前自检是否存在用 `!important` 覆盖 `mkBtn()` 颜色、高度或阴影的规则。
3. **视觉验收必须与功能验收并列**：
   - 自动化单测通过**不等于** UI 验收通过。
   - 凡修改 UI/CSS/布局，必须重新构建产物并在真实浏览器（如运行 `.wrangler/webbin-fold-check.mjs` 或打开 `dev/preview.html`）中截取并**肉眼核对**：
     - 浅色默认 + 浅色展开
     - 深色默认 + 深色展开
     - 窄屏（`390px`）
     - 若改动扩展独立页，需检查其暗色/浅色与窄屏效果
   - **对照核验清单**：
     - [ ] 新页面与其它 Tab（或 `dev/stashdock-demo.html`）放在一起看，色温一致、无暖米/粉红跳戏？
     - [ ] 主按钮是高对比黑白胶囊、桌面按钮高度与分段滑轨比例协调（~30px）？
     - [ ] 展开区、列表空态、`加载更多`、确认卡片均无错位、贴边或双重分割线？
     - [ ] 油猴模式与扩展模式在浅色、深色、窄屏下表现一致？

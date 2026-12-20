// 存储与同步面板渲染与关键操作测试
// 运行:node test/storage-panel.test.mjs
import { readFileSync } from "node:fs";
import { createStoragePanel } from "../userscript/src/ui/storage-panel.js";

let pass = 0, fail = 0;
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}  ${detail || ""}`); }
};

const innerHtmlUses = [];
const created = [];

class El {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentElement = null;
    this._attrs = {};
    this._listeners = {};
    this._text = "";
    this.className = "";
    this.disabled = false;
    this.title = "";
  }
  get textContent() {
    if (this._text) return this._text;
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) { this._text = String(v); this.children = []; }
  set innerHTML(v) { innerHtmlUses.push(String(v)); }
  get innerHTML() { return ""; }
  setAttribute(k, v) { this._attrs[k] = String(v); if (k === "title") this.title = String(v); }
  getAttribute(k) { return this._attrs[k] ?? null; }
  removeAttribute(k) { delete this._attrs[k]; }
  addEventListener(type, fn) { (this._listeners[type] ||= []).push(fn); }
  removeEventListener(type, fn) { this._listeners[type] = (this._listeners[type] || []).filter((f) => f !== fn); }
  fire(type) {
    const event = { target: this, preventDefault() {}, stopPropagation() {} };
    for (const fn of [...(this._listeners[type] || [])]) fn.call(this, event);
  }
  append(...nodes) {
    for (const node of nodes.flat()) {
      if (node == null) continue;
      const child = typeof node === "string" ? makeText(node) : node;
      child.parentElement = this;
      this.children.push(child);
    }
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) { this.children = []; this._text = ""; this.append(...nodes); }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((c) => c !== this); }
}

function makeText(text) {
  const node = new El("#text");
  node._text = String(text);
  return node;
}

const document = {
  createElement(tag) { const node = new El(tag); created.push(node); return node; },
  createTextNode(text) { return makeText(text); },
};
globalThis.document = document;

function* walk(node) {
  yield node;
  for (const child of node.children || []) yield* walk(child);
}
const findAll = (root, pred) => [...walk(root)].filter((e) => e.tagName !== "#TEXT" && pred(e));
const textOf = (root) => root.textContent;
const byButton = (root, text) => findAll(root, (e) => e.tagName === "BUTTON" && e.textContent.trim() === text)[0];
const click = (el) => { if (el) el.fire("click"); else throw new Error("按钮不存在"); };
const hasText = (root, text) => textOf(root).includes(text);
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const ALLOWED = new Set(["recount", "configure", "sync", "moveToAccount", "pause", "resume", "retry", "disconnect"]);

function harness({ info, expanded = true, extension = false, rejectAction, rejectInfo } = {}) {
  const calls = [];
  let reads = 0;
  const state = { info: info ?? {} };
  const animations = [];
  const { element: root, refresh } = createStoragePanel({
    extension,
    makeButton(label, onClick) {
      const node = document.createElement("button");
      node.className = "wi-btn";
      node.textContent = label;
      node.addEventListener("click", onClick);
      return node;
    },
    playAnim(node, name) { animations.push({ node, name }); },
    getInfo: () => {
      reads++;
      return rejectInfo ? Promise.reject(new Error("读取失败")) : Promise.resolve(state.info);
    },
    action: (name, payload) => {
      calls.push({ name, payload });
      return rejectAction ? Promise.reject(new Error("动作失败")) : Promise.resolve();
    },
  });
  function toggle(open) {
    root.open = open;
    root.fire("toggle");
  }
  if (expanded) toggle(true);
  return { root, calls, state, toggle, animations, refresh, get reads() { return reads; } };
}

const FULL = {
  session: "sess-1",
  count: 12,
  bytes: 2048,
  localCount: 2,
  localBytes: 200,
  localIds: ["a".repeat(32), "b".repeat(32)],
  accountCount: 10,
  unsyncedCount: 1,
  byKind: {
    subtitle: { count: 5, bytes: 1024 },
    comments: { count: 3, bytes: 512 },
    web: { count: 2, bytes: 256 },
    link: { count: 1, bytes: 128 },
    other: { count: 1, bytes: 128 },
  },
  pending: 4,
  pendingBytes: 1024,
  failed: 2,
  failures: [{ title: "失败条目", reason: "请求超时" }],
  waitMs: 12000,
  connected: true,
  endpoint: "https://webbin.example.workers.dev",
  paused: false,
  running: true,
  lastError: "网络超时",
  warning: "接近备份体积上限",
};

console.log("设置中的折叠与动效");
{
  const h = harness({ info: FULL, expanded: false });
  await settle();
  const summary = h.root.children[0];
  check("默认折叠且只构造摘要", !h.root.open && h.root.children.length === 1 && summary.tagName === "SUMMARY");
  check("折叠行展示条数、用量及异常", hasText(summary, "存储与同步") && hasText(summary, "12 条 · 2 KB · 2 条失败"));
  check("未展开不创建按钮", !byButton(h.root, "刷新") && h.animations.length === 0);
  h.toggle(true);
  check("展开复用 slide 动效", h.animations[0].node === h.root.children[1] && h.animations[0].name === "slide");
  check("复用设置按钮", byButton(h.root, "上传本地条目（2）").className === "wi-btn wi-local-primary");
  click(byButton(h.root, "上传本地条目（2）"));
  h.toggle(false);
  check("收起时释放操作区", h.root.children.length === 1);
  h.toggle(true);
  check("重新展开不保留之前的确认", !byButton(h.root, "确认上传") && !h.calls.length);
  check("反复开合不触发额外读取", h.reads === 1);
  h.state.info = { ...FULL, count: 13 };
  await h.refresh();
  check("刷新保留原折叠行与展开状态", h.root.open && h.root.children[0] === summary && hasText(summary, "13 条"));
  check("刷新不重复播放动效", h.animations.length === 2);
}

console.log("初始渲染与账号空间状态");
{
  const h = harness({ info: FULL });
  check("同步返回 DOM 元素", h.root instanceof El && h.root.tagName === "DETAILS");
  check("读取前显示加载状态", hasText(h.root, "正在读取存储信息"));
  await settle();
  check("展示条目数与分类", hasText(h.root, "12") && ["字幕", "评论", "网页", "仅链接", "其他"].every((k) => hasText(h.root, k)));
  check("标注估算不等于磁盘占用", hasText(h.root, "不等于设备实际磁盘占用"));
  check("展示云端与本机条目数量", hasText(h.root, "云端条目 10 条") && hasText(h.root, "本机条目 2 条"));
  check("展示目标地址与失败明细", hasText(h.root, "https://webbin.example.workers.dev") && hasText(h.root, "失败条目"));
  check("不包含已移除的云端迁入或自动上传开关或手动清缓存按钮",
    !byButton(h.root, "从云端迁入") && !hasText(h.root, "自动上传：") && !hasText(h.root, "清理云端本地缓存"));
}

console.log("未连接与异常");
{
  const h = harness({ info: {} });
  await settle();
  check("未连接时隐藏同步操作按钮",
    ["立即同步", "断开连接", "暂停同步", "继续同步", "重试失败项"].every((label) => !byButton(h.root, label)));
  check("未连接时可配置与核算", !byButton(h.root, "连接 Cloudflare").disabled && !byButton(h.root, "重新核算").disabled);
  const bad = harness({ info: {}, rejectInfo: true });
  await settle();
  check("getInfo 失败渲染 role=alert", hasText(bad.root, "读取存储信息失败") && findAll(bad.root, (e) => e.getAttribute("role") === "alert").length > 0);
}

console.log("移入当前账号与断开连接确认");
{
  const h = harness({ info: FULL });
  await settle();
  click(byButton(h.root, "上传本地条目（2）"));
  check("点击上传前需二次确认", h.calls.length === 0 && hasText(h.root, "确认上传本地条目") && hasText(h.root, "2 条本机条目"));
  click(byButton(h.root, "确认上传"));
  await settle();
  check("确认后调用 moveToAccount", h.calls.length === 1 && h.calls[0].name === "moveToAccount" && h.calls[0].payload.ids.length === 2);

  click(byButton(h.root, "断开连接"));
  check("断开连接提示清理账号缓存并保留仅本机与未同步离线新收藏",
    hasText(h.root, "清理本机上的云端账号缓存") && hasText(h.root, "仅本机资料全部保留") && hasText(h.root, "1 条离线新收藏尚未上传"));
  click(byButton(h.root, "确认断开"));
  await settle();
  check("确认后调用 disconnect", h.calls.at(-1).name === "disconnect" && h.calls.at(-1).payload.keepUnsynced === true);
}

console.log("立即同步、暂停、继续与重试");
{
  const h = harness({ info: FULL });
  await settle();
  click(byButton(h.root, "立即同步"));
  await settle();
  check("立即同步调用 sync", h.calls.at(-1)?.name === "sync");
  click(byButton(h.root, "暂停同步"));
  await settle();
  check("暂停调用 pause", h.calls.at(-1)?.name === "pause");

  const paused = harness({ info: { ...FULL, running: false, paused: true } });
  await settle();
  click(byButton(paused.root, "继续同步"));
  await settle();
  check("继续调用 resume", paused.calls.at(-1)?.name === "resume");
  click(byButton(paused.root, "重试失败项"));
  click(byButton(paused.root, "确认重试"));
  await settle();
  check("确认后调用 retry", paused.calls.at(-1)?.name === "retry");
}

console.log("安全、样式与环境标识");
{
  const evil = "<img src=x onerror=alert(1)>";
  const h = harness({ info: { ...FULL, lastError: evil, endpoint: "https://w.dev/?token=secret" } });
  await settle();
  check("外部字符串按文本渲染且不泄露凭据", hasText(h.root, evil) && !hasText(h.root, "secret") && innerHtmlUses.length === 0);
  const css = readFileSync(new URL("../userscript/src/ui/local.css", import.meta.url), "utf8");
  check("复用设置页样式并兼顾深色、触屏与减少动态效果",
    css.includes(".wi-storage-panel") && css.includes("prefers-color-scheme: dark") && css.includes("min-height: 44px") && css.includes("prefers-reduced-motion: reduce"));
  const ext = harness({ info: FULL, extension: true });
  await settle();
  check("扩展与脚本环境提示区分", hasText(ext.root, "后台继续同步") && hasText(h.root, "重开面板自动恢复"));
  check("未出现约定外的操作名", h.calls.every((c) => ALLOWED.has(c.name)));
}

console.log("油猴端内联 Cloudflare 配置表单");
{
  const calls = [];
  const p = createStoragePanel({
    getInfo: () => Promise.resolve({ ...FULL, connected: false, endpoint: "", accountCount: 0, localCount: 0, localIds: [] }),
    action: (name, payload) => { calls.push({ name, payload }); return Promise.resolve(); },
    extension: false,
    inlineConfig: true,
    makeButton: (label, onClick) => {
      const b = document.createElement("button");
      b.className = "wi-btn";
      b.textContent = label;
      b.addEventListener("click", onClick);
      return b;
    },
    playAnim: () => {},
  });
  p.element.open = true;
  p.element.fire("toggle");
  await settle();
  const urlInput = findAll(p.element, (e) => e.tagName === "INPUT" && e.getAttribute("aria-label") === "Worker 地址")[0];
  const tokInput = findAll(p.element, (e) => e.tagName === "INPUT" && e.getAttribute("aria-label") === "鉴权 Token")[0];
  check("内联表单包含 Worker 地址与鉴权 Token 输入框", Boolean(urlInput && tokInput));
  click(byButton(p.element, "连接 Cloudflare"));
  check("空输入时给出内联校验提示且不触发 action", calls.length === 0 && hasText(p.element, "请输入 Worker 地址"));
  urlInput.value = "https://webbin.example.com/";
  urlInput.fire("input");
  tokInput.value = "my-secret-token";
  tokInput.fire("input");
  click(byButton(p.element, "连接 Cloudflare"));
  await settle();
  check("提交内联表单以规范 origin 和 token 调用 configure", calls.length === 1 && calls[0].name === "configure"
    && calls[0].payload.endpoint === "https://webbin.example.com" && calls[0].payload.token === "my-secret-token");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;

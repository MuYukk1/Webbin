// 存储面板(方案 A 设置页共用组件)渲染与关键操作测试
// 运行:node test/storage-panel.test.mjs
// 用最小 DOM 桩驱动 userscript/src/ui/storage-panel.js,不依赖浏览器与真实账号
import { readFileSync } from "node:fs";
import { createStoragePanel } from "../userscript/src/ui/storage-panel.js";

let pass = 0, fail = 0;
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}  ${detail || ""}`); }
};

// ---------- 最小 DOM 桩 ----------
// innerHTML 赋值一律记录并视为违规:组件不得用 innerHTML 插入任何字符串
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

const ALLOWED = new Set(["recount", "configure", "auto", "uploadAll", "pause", "resume", "retry", "disconnect"]);

// 构造面板:记录 action 调用,getInfo 返回可变的 info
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
  historyIds: ["a", "b"], historyBytes: 200,
  count: 12,
  bytes: 2048,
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
  uploaded: 6,
  connected: true,
  endpoint: "https://webbin.example.workers.dev",
  auto: false,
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
  check("折叠行展示条数、用量及异常", hasText(summary, "存储与上传") && hasText(summary, "12 条 · 2 KB · 2 条失败"));
  check("未展开不创建按钮", !byButton(h.root, "刷新") && h.animations.length === 0);
  h.toggle(true);
  check("展开复用 slide 动效", h.animations[0].node === h.root.children[1] && h.animations[0].name === "slide");
  check("复用设置按钮", byButton(h.root, "补传历史资料").className === "wi-btn wi-local-primary");
  click(byButton(h.root, "补传历史资料"));
  h.toggle(false);
  check("收起时释放操作区", h.root.children.length === 1);
  h.toggle(true);
  check("重新展开不保留之前的确认", !byButton(h.root, "确认补传历史") && !h.calls.length);
  check("反复开合不触发额外读取", h.reads === 1);
  h.state.info = { ...FULL, count: 13 };
  await h.refresh();
  check("刷新保留原折叠行与展开状态", h.root.open && h.root.children[0] === summary && hasText(summary, "13 条"));
  check("刷新不重复播放动效", h.animations.length === 2);
  h.toggle(false);
  h.state.info = { ...FULL, count: 14 };
  await h.refresh();
  check("导入等外部更新只刷新折叠摘要", hasText(summary, "14 条") && h.root.children.length === 1);
}

console.log("初始渲染");
{
  const h = harness({ info: FULL });
  check("同步返回 DOM 元素", h.root instanceof El && h.root.tagName === "DETAILS", h.root?.tagName);
  check("创建时立即读取一次", h.reads === 1, `reads=${h.reads}`);
  check("读取前显示加载状态", hasText(h.root, "正在读取存储信息"));
  await settle();
  check("读取后不再显示加载状态", !hasText(h.root, "正在读取存储信息"));
  check("展示条目数", hasText(h.root, "12"));
  check("展示估算总字节", hasText(h.root, "2 KB") && hasText(h.root, "2,048 字节"));
  check("标注估算不等于磁盘占用", hasText(h.root, "不等于设备实际磁盘占用"));
  check("展示五类分类大小", ["字幕", "评论", "网页", "仅链接", "其他"].every((k) => hasText(h.root, k)) && hasText(h.root, "1 KB"));
  check("展示待传数与大小", hasText(h.root, "待传") && hasText(h.root, "4 条") && hasText(h.root, "约 1 KB"));
  check("展示已上传与失败数", hasText(h.root, "已上传") && hasText(h.root, "上传失败"));
  check("展示上传状态", hasText(h.root, "正在上传"));
  check("展示目标地址", hasText(h.root, "https://webbin.example.workers.dev"));
  check("展示失败摘要与最近错误", hasText(h.root, "2 条上传失败") && hasText(h.root, "最近错误：网络超时"));
  check("展示 warning", hasText(h.root, "接近备份体积上限"));
  check("明确默认不补历史", hasText(h.root, "历史资料不会自动补传"));
  check("提供重新核算按钮", Boolean(byButton(h.root, "重新核算")));
  check("提供手动刷新按钮", Boolean(byButton(h.root, "刷新")));
}

console.log("字段缺失与异常");
{
  const h = harness({ info: {} });
  await settle();
  check("字段全缺失不抛错", h.root.children.length > 0);
  check("缺失数值显示占位", hasText(h.root, "—"));
  check("未连接时隐藏上传相关按钮",
    ["补传历史资料", "断开连接", "暂停上传", "继续上传", "重试失败项", "自动上传：已关闭"].every(label => !byButton(h.root, label)));
  check("没有资料时不铺开空分类", !findAll(h.root, e => e.tagName === "LI").length);
  const one = harness({ info: { ...FULL, byKind: { web: FULL.byKind.web, link: { count: 0, bytes: 0 } } } });
  await settle();
  check("仅展示有记录的分类", findAll(one.root, e => e.tagName === "LI").length === 1 && hasText(one.root, "网页") && !hasText(one.root, "仅链接"));
  check("未连接时仍可配置与核算", !byButton(h.root, "配置 Cloudflare").disabled && !byButton(h.root, "重新核算").disabled);

  const bad = harness({ info: {}, rejectInfo: true });
  await settle();
  check("getInfo 失败渲染错误", hasText(bad.root, "读取存储信息失败：读取失败"));
  check("getInfo 失败使用 role=alert", findAll(bad.root, (e) => e.getAttribute("role") === "alert").length > 0);
}

console.log("重算与刷新");
{
  const h = harness({ info: FULL });
  await settle();
  click(byButton(h.root, "重新核算"));
  check("重算立即进入进行中状态", hasText(h.root, "正在重新核算"));
  await settle();
  check("重算调用 action('recount')", h.calls.length === 1 && h.calls[0].name === "recount" && h.calls[0].payload === undefined, JSON.stringify(h.calls));
  check("重算成功后刷新一次", h.reads === 2, `reads=${h.reads}`);
  check("重算成功给出结果提示", hasText(h.root, "已重新核算用量"));
  click(byButton(h.root, "刷新"));
  await settle();
  check("手动刷新再次读取", h.reads === 3, `reads=${h.reads}`);
  check("刷新不触发任何 action", h.calls.length === 1);
}

console.log("动作异常");
{
  const h = harness({ info: FULL, rejectAction: true });
  await settle();
  click(byButton(h.root, "重新核算"));
  await settle();
  check("动作异常渲染错误", hasText(h.root, "重新核算失败：动作失败"));
  check("动作异常后不刷新", h.reads === 1, `reads=${h.reads}`);
  check("动作异常后按钮恢复可用", !byButton(h.root, "重新核算").disabled);
}

console.log("历史补传需显式确认");
{
  const h = harness({ info: FULL });
  await settle();
  click(byButton(h.root, "补传历史资料"));
  check("点击后不直接上传", h.calls.length === 0, JSON.stringify(h.calls));
  check("出现确认说明", hasText(h.root, "确认补传历史资料") && hasText(h.root, "默认只上传开启之后新增的资料"));
  check("确认框只展示未入队的历史资料", hasText(h.root, "2 条历史资料") && hasText(h.root, "约 200 B"));
  click(byButton(h.root, "取消"));
  check("取消后不上传且确认框消失", h.calls.length === 0 && !hasText(h.root, "确认补传历史资料"));
  click(byButton(h.root, "补传历史资料"));
  click(byButton(h.root, "确认补传历史"));
  await settle();
  check("确认后才调用 uploadAll", h.calls.length === 1 && h.calls[0].name === "uploadAll", JSON.stringify(h.calls));
  check("uploadAll 成功后刷新", h.reads === 2, `reads=${h.reads}`);

  const none = harness({ info: { ...FULL, pending: 0, pendingBytes: 0, historyIds: [] } });
  await settle();
  check("无待传资料时禁用补传", byButton(none.root, "补传历史资料").disabled);
}

console.log("断开需显式确认");
{
  const h = harness({ info: FULL });
  await settle();
  click(byButton(h.root, "断开连接"));
  check("点击后不直接断开", h.calls.length === 0);
  check("说明保留本机资料", hasText(h.root, "本机资料全部保留") && hasText(h.root, "不会删除"));
  click(byButton(h.root, "确认断开"));
  await settle();
  check("确认后才调用 disconnect", h.calls.length === 1 && h.calls[0].name === "disconnect", JSON.stringify(h.calls));
}

console.log("CF 自动上传开关");
{
  const h = harness({ info: { ...FULL, auto: false } });
  await settle();
  click(byButton(h.root, "自动上传：已关闭"));
  check("开启前先说明并确认", h.calls.length === 0 && hasText(h.root, "确认开启自动上传") && hasText(h.root, "历史资料不会补传"));
  click(byButton(h.root, "确认开启"));
  await settle();
  check("确认后调用 auto({enabled:true})", h.calls.length === 1 && h.calls[0].name === "auto" && h.calls[0].payload?.enabled === true, JSON.stringify(h.calls));

  const on = harness({ info: { ...FULL, auto: true } });
  await settle();
  check("已开启时按钮反映状态", byButton(on.root, "自动上传：已开启").getAttribute("aria-pressed") === "true");
  click(byButton(on.root, "自动上传：已开启"));
  await settle();
  check("关闭自动上传直接执行", on.calls.length === 1 && on.calls[0].name === "auto" && on.calls[0].payload?.enabled === false, JSON.stringify(on.calls));
}

console.log("暂停、继续与重试");
{
  const h = harness({ info: { ...FULL, running: true, paused: false } });
  await settle();
  check("运行中可暂停、不可继续", !byButton(h.root, "暂停上传").disabled && !byButton(h.root, "继续上传"));
  click(byButton(h.root, "暂停上传"));
  await settle();
  check("暂停调用 action('pause')", h.calls.at(-1)?.name === "pause");

  const paused = harness({ info: { ...FULL, running: false, paused: true } });
  await settle();
  check("已暂停时可继续、不可暂停", !byButton(paused.root, "暂停上传") && !byButton(paused.root, "继续上传").disabled);
  check("已暂停时状态文案", hasText(paused.root, "上传已暂停"));
  click(byButton(paused.root, "继续上传"));
  await settle();
  check("继续调用 action('resume')", paused.calls.at(-1)?.name === "resume");

  click(byButton(h.root, "重试失败项"));
  check("重试前先确认", h.calls.at(-1)?.name === "pause" && hasText(h.root, "确认重试失败项") && hasText(h.root, "2 条上传失败的资料"));
  click(byButton(h.root, "确认重试"));
  await settle();
  check("确认后调用 retry", h.calls.at(-1)?.name === "retry");

  const clean = harness({ info: { ...FULL, failed: 0, lastError: "" } });
  await settle();
  check("无失败项时隐藏重试", !byButton(clean.root, "重试失败项"));
  check("无失败项时不显示失败摘要", !hasText(clean.root, "条上传失败"));
}

console.log("外部配置与口令");
{
  const h = harness({ info: FULL });
  await settle();
  click(byButton(h.root, "配置 Cloudflare"));
  await settle();
  check("configure 不带任何载荷", h.calls.length === 1 && h.calls[0].name === "configure" && h.calls[0].payload === undefined, JSON.stringify(h.calls));
  check("面板内没有任何输入框", findAll(h.root, (e) => e.tagName === "INPUT" || e.tagName === "TEXTAREA").length === 0);
  check("面板不出现口令字样", !hasText(h.root, "TOKEN") && !hasText(h.root, "口令"));
}

console.log("安全与约定");
{
  const evil = "<img src=x onerror=alert(1)>";
  const h = harness({ info: { ...FULL, lastError: evil, endpoint: "https://w.dev/?token=secret" } });
  await settle();
  check("外部字符串按文本渲染", hasText(h.root, evil));
  check("未产生注入元素", findAll(h.root, (e) => e.tagName === "IMG" || e.tagName === "SCRIPT").length === 0);
  check("目标地址不回显查询串里的凭据", !hasText(h.root, "secret") && hasText(h.root, "https://w.dev"));
  check("全程未使用 innerHTML", innerHtmlUses.length === 0, innerHtmlUses.join("|"));
  const styles = findAll(h.root, (e) => e.tagName === "STYLE");
  const css = readFileSync(new URL("../userscript/src/ui/local.css", import.meta.url), "utf8");
  check("复用设置页样式，不重复注入样式表", styles.length === 0 && css.includes(".wi-storage-panel"));
  check("兼顾深色、触屏与减少动态效果", css.includes("prefers-color-scheme: dark") && css.includes("min-height: 44px") && css.includes("prefers-reduced-motion: reduce"));
}

console.log("不轮询");
{
  const h = harness({ info: FULL });
  await settle();
  const before = h.reads;
  for (let i = 0; i < 20; i++) await settle();
  check("无操作时不再读取", h.reads === before, `before=${before} after=${h.reads}`);
  check("未创建定时器以外的读取路径", h.calls.length === 0);
}

console.log("扩展与脚本两种环境");
{
  const ext = harness({ info: FULL, extension: true });
  await settle();
  check("扩展环境标识", hasText(ext.root, "扩展本地库") || hasText(ext.root, "后台继续上传"));
  const us = harness({ info: FULL, extension: false });
  await settle();
  check("脚本环境标识", hasText(us.root, "再次打开面板时恢复"));
}

// 汇总:所有出现过的 action 名必须在约定集合内
{
  const names = new Set();
  const probe = harness({ info: FULL });
  await settle();
  for (const label of ["重新核算", "配置 Cloudflare", "暂停上传", "继续上传"]) {
    const b = byButton(probe.root, label);
    if (b && !b.disabled) { click(b); await settle(); }
  }
  for (const c of probe.calls) names.add(c.name);
  check("未出现约定外的操作名", [...names].every((n) => ALLOWED.has(n)), [...names].join(","));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;

// 插件和脚本共用设置页的折叠行、按钮与动效。只读用量摘要，展开时才创建操作区。
// 连接配置由外部界面处理，目标地址和错误只用文本节点展示。

const KIND_LABELS = [
  ["subtitle", "字幕"],
  ["comments", "评论"],
  ["web", "网页"],
  ["link", "仅链接"],
  ["other", "其他"],
];

const ALLOWED_ACTIONS = new Set([
  "recount", "configure", "auto", "uploadAll", "pause", "resume", "retry", "disconnect",
]);

const PENDING_TEXT = {
  recount: "正在重新核算…",
  configure: "正在调起外部配置…",
  auto: "正在更新自动上传…",
  uploadAll: "正在补传历史资料…",
  pause: "正在暂停上传…",
  resume: "正在继续上传…",
  retry: "正在重试失败项…",
  disconnect: "正在断开连接…",
};

const DONE_TEXT = {
  recount: "已重新核算用量。",
  configure: "已调起外部配置。",
  auto: "自动上传设置已更新。",
  uploadAll: "已开始补传历史资料。",
  pause: "已暂停上传。",
  resume: "已继续上传。",
  retry: "已开始重试失败项。",
  disconnect: "已断开连接。",
};

const ACTION_LABELS = {
  recount: "重新核算",
  configure: "调起外部配置",
  auto: "更新自动上传",
  uploadAll: "补传历史资料",
  pause: "暂停上传",
  resume: "继续上传",
  retry: "重试失败项",
  disconnect: "断开连接",
};

function toNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function message(error) {
  const raw = error && typeof error.message === "string" && error.message ? error.message : error;
  const text = typeof raw === "string" ? raw : String(raw ?? "");
  return text.trim().slice(0, 300) || "未知错误";
}

function formatCount(value) {
  const n = toNumber(value);
  return n == null ? "—" : String(Math.round(n));
}

function formatBytes(value) {
  const n = toNumber(value);
  if (n == null || n < 0) return "—";
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let size = n / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return `${size >= 100 ? Math.round(size) : Number(size.toFixed(1))} ${units[unit]}`;
}

function exactBytes(value) {
  const n = toNumber(value);
  return n == null ? "" : `${Math.round(n).toLocaleString("en-US")} 字节`;
}

// 目标地址只回显协议、主机与路径:查询串、片段和凭据里可能夹带口令,一律不显示
function safeEndpoint(value) {
  const raw = toText(value);
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "已配置地址";
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return /[?#@]/.test(raw) ? "已配置地址" : raw;
  }
}

export function createStoragePanel({ getInfo, action, extension, makeButton, playAnim } = {}) {
  if (typeof getInfo !== "function") throw new TypeError("createStoragePanel 需要 getInfo 函数");
  if (typeof action !== "function") throw new TypeError("createStoragePanel 需要 action 函数");
  const doc = globalThis.document;
  if (!doc || typeof doc.createElement !== "function") throw new TypeError("createStoragePanel 需要浏览器 DOM 环境");
  const isExtension = extension === true;

  let info = null;
  let loadError = "";
  let loading = true;
  let busy = "";
  let notice = null;
  let pendingConfirm = null;
  let readSeq = 0;

  const el = (tag, attrs, ...children) => {
    const node = doc.createElement(tag);
    if (attrs) {
      for (const [key, value] of Object.entries(attrs)) {
        if (value == null || value === false) continue;
        if (key === "class") node.className = String(value);
        else node.setAttribute(key, value === true ? "" : String(value));
      }
    }
    for (const child of children.flat()) {
      if (child == null || child === false) continue;
      node.append(typeof child === "string" || typeof child === "number" ? doc.createTextNode(String(child)) : child);
    }
    return node;
  };

  const root = el("details", { class: "wi-storage-panel", "data-wi-storage-panel": "1" });
  const meta = el("span", { class: "wi-sp-meta" });
  root.append(el("summary", null, el("span", null, "存储与上传"), meta));
  let body = null;

  const button = (label, onClick, options = {}) => {
    const node = makeButton(label, (event) => {
      if (!isExtension && event?.isTrusted === false) return;
      if (!node.disabled) onClick();
    }, options.variant);
    node.type = "button";
    if (options.variant === "primary") node.className += " wi-local-primary";
    else if (options.variant === "danger") node.className += " wi-local-danger";
    if (options.title) node.title = options.title;
    if (options.pressed != null) node.setAttribute("aria-pressed", String(options.pressed));
    node.disabled = Boolean(busy || options.disabled);
    return node;
  };

  const view = () => {
    const src = info && typeof info === "object" ? info : {};
    const byKind = src.byKind && typeof src.byKind === "object" ? src.byKind : null;
    return {
      count: toNumber(src.count),
      bytes: toNumber(src.bytes),
      byKind,
      pending: toNumber(src.pending),
      pendingBytes: toNumber(src.pendingBytes),
      historyIds: Array.isArray(src.historyIds) ? src.historyIds : [],
      historyBytes: toNumber(src.historyBytes),
      session: src.session,
      failed: toNumber(src.failed),
      uploaded: toNumber(src.uploaded),
      connected: src.connected === true,
      endpoint: safeEndpoint(src.endpoint),
      auto: src.auto === true,
      paused: src.paused === true,
      running: src.running === true,
      lastError: toText(src.lastError),
      warning: toText(src.warning),
    };
  };

  function refresh() {
    const seq = ++readSeq;
    loading = true;
    pendingConfirm = null;
    render();
    let pending;
    try { pending = Promise.resolve(getInfo()); } catch (error) { pending = Promise.reject(error); }
    return pending
      .then((next) => {
        if (seq !== readSeq) return;
        info = next && typeof next === "object" ? next : {};
        loadError = "";
        loading = false;
        render();
      })
      .catch((error) => {
        if (seq !== readSeq) return;
        loadError = `读取存储信息失败：${message(error)}`;
        loading = false;
        render();
      });
  }

  // 动作失败只渲染错误，不再读取;成功才刷新一次
  function run(name, payload) {
    if (busy) return Promise.resolve();
    if (!ALLOWED_ACTIONS.has(name)) {
      notice = { text: `不支持的操作：${name}`, isError: true };
      render();
      return Promise.resolve();
    }
    busy = name;
    pendingConfirm = null;
    notice = { text: PENDING_TEXT[name], isError: false };
    render();
    return Promise.resolve()
      .then(() => action(name, info?.session && !["configure", "recount"].includes(name)
        ? { ...payload, session: info.session } : payload))
      .then(() => {
        busy = "";
        notice = { text: DONE_TEXT[name], isError: false };
        return refresh();
      })
      .catch((error) => {
        busy = "";
        notice = { text: `${ACTION_LABELS[name]}失败：${message(error)}`, isError: true };
        render();
      });
  }

  function ask(spec) {
    if (busy) return;
    pendingConfirm = spec;
    notice = null;
    render();
  }

  const uploadSpec = (v) => ({
    name: "uploadAll",
    payload: { ids: v.historyIds, session: v.session },
    title: "确认补传历史资料",
    lines: [
      `将把 ${v.historyIds.length} 条历史资料（约 ${formatBytes(v.historyBytes)}）发送到 ${v.endpoint}。`,
      "默认只上传开启之后新增的资料，历史补传需要你手动确认。",
      "上传失败不影响本机资料，可稍后重试。",
    ],
    confirmLabel: "确认补传历史",
  });

  const autoOnSpec = () => ({
    name: "auto",
    payload: { enabled: true },
    title: "确认开启自动上传",
    lines: [
      "开启后，今后新增的资料会自动上传到已连接的 Cloudflare。",
      "历史资料不会补传，需要时请手动补传。",
    ],
    confirmLabel: "确认开启",
  });

  const retrySpec = (v) => ({
    name: "retry",
    payload: undefined,
    title: "确认重试失败项",
    lines: [
      `将重新发送 ${formatCount(v.failed)} 条上传失败的资料。`,
      "已经成功的条目不会重复上传。",
    ],
    confirmLabel: "确认重试",
  });

  const disconnectSpec = () => ({
    name: "disconnect",
    payload: undefined,
    title: "确认断开连接",
    lines: [
      "断开后停止上传，本机资料全部保留。",
      "已经上传到云端的资料不会删除。",
      "未完成的待传任务会暂停，重新连接后可继续。",
    ],
    confirmLabel: "确认断开",
  });

  function summaryText(v) {
    if (!info && loading) return "读取中…";
    const parts = [`${formatCount(v.count)} 条`, formatBytes(v.bytes)];
    if (loadError) parts.push("读取失败");
    else if (notice?.isError) parts.push("操作失败");
    else if (v.failed) parts.push(`${formatCount(v.failed)} 条失败`);
    else if (v.warning || v.lastError) parts.push("有提醒");
    else if (v.connected && v.paused) parts.push("已暂停");
    else if (v.connected && v.pending) parts.push(`待传 ${formatCount(v.pending)} 条`);
    else if (v.connected) parts.push("已连接");
    return parts.join(" · ");
  }

  function usageRow(v) {
    const kinds = KIND_LABELS.filter(([key]) => v.byKind?.[key]?.count > 0);
    const breakdown = kinds.map(([key, label]) => {
      const entry = v.byKind[key];
      return el("li", null, el("span", null, label),
        el("span", null, `${formatCount(entry.count)} 条 · ${formatBytes(entry.bytes)}`));
    });
    const bytes = exactBytes(v.bytes);
    return el("section", { class: "wi-local-row wi-sp-section" },
      el("div", { class: "wi-sp-head" },
        el("h3", null, "本机用量"),
        el("div", { class: "wi-local-actions" },
          button("重新核算", () => run("recount"), { title: "按现有条目重新统计条数与字节" }),
          button("刷新", () => refresh(), { title: "更新用量和上传进度" }))),
      breakdown.length ? el("ul", { class: "wi-sp-kinds" }, ...breakdown) : null,
      el("p", { class: "wi-sp-note" }, `估算 ${bytes || "—"}，不等于设备实际磁盘占用。`));
  }

  function uploadRow(v) {
    const lines = [];
    const actions = el("div", { class: "wi-local-actions" });
    if (v.connected) {
      const state = v.paused ? "上传已暂停" : v.running ? "正在上传…" : "已连接 Cloudflare";
      lines.push(el("p", null, [state, v.endpoint].filter(Boolean).join(" · ")));
    } else {
      lines.push(el("p", null, "未连接，资料只保存在本机。"));
    }
    if (v.connected || v.pending || v.failed || v.uploaded) {
      const pending = v.pendingBytes ? `（约 ${formatBytes(v.pendingBytes)}）` : "";
      lines.push(el("p", null, `已上传 ${formatCount(v.uploaded)} 条 · 待传 ${formatCount(v.pending)} 条${pending}`));
    }
    if (v.failed) lines.push(el("p", { class: "wi-sp-error" }, `${formatCount(v.failed)} 条上传失败，可重试。`));
    if (v.lastError) lines.push(el("p", { class: "wi-sp-error" }, `最近错误：${v.lastError}`));
    if (v.warning) lines.push(el("p", { class: "wi-sp-error" }, v.warning));

    if (v.connected) {
      lines.push(el("p", { class: "wi-sp-hint" }, "自动上传仅适用于开启后新增的资料，历史资料不会自动补传。"));
      lines.push(el("p", { class: "wi-sp-hint" }, isExtension
        ? "扩展可在后台继续上传。点「刷新」查看进度。"
        : "关闭网页会中断上传，再次打开面板时恢复。点「刷新」查看进度。"));
      actions.append(
        button(v.auto ? "自动上传：已开启" : "自动上传：已关闭", () => {
          if (v.auto) run("auto", { enabled: false });
          else ask(autoOnSpec());
        }, { pressed: v.auto, title: "切换今后新增资料的自动上传" }),
        button("补传历史资料", () => ask(uploadSpec(v)), {
          variant: "primary", disabled: !v.historyIds.length,
          title: !v.historyIds.length ? "没有未入队的历史资料" : "需要确认后才会补传历史",
        }));
      if (v.paused) actions.append(button("继续上传", () => run("resume")));
      else if (v.running || v.pending) actions.append(button("暂停上传", () => run("pause")));
      if (v.failed) actions.append(button("重试失败项", () => ask(retrySpec(v))));
    }
    actions.append(button("配置 Cloudflare", () => run("configure"), {
      variant: v.connected ? undefined : "primary", title: "打开连接设置",
    }));
    if (v.connected) actions.append(button("断开连接", () => ask(disconnectSpec()), { variant: "danger" }));

    if (!v.connected && !v.pending && !v.failed && !v.uploaded && !v.lastError && !v.warning) {
      return el("section", { class: "wi-local-row wi-sp-section" },
        el("div", { class: "wi-sp-head" },
          el("div", null, el("h3", null, "Cloudflare 上传"), ...lines),
          actions));
    }
    actions.className = "wi-local-actions wi-sp-upload-actions";
    return el("section", { class: "wi-local-row wi-sp-section" },
      el("h3", null, "Cloudflare 上传"),
      el("div", { class: "wi-sp-upload-meta" }, ...lines),
      actions);
  }

  function confirmBox() {
    const spec = pendingConfirm;
    return el("div", { class: "wi-local-row wi-sp-confirm", role: "group", "aria-label": spec.title },
      el("div", null, el("h3", null, spec.title), ...spec.lines.map((line) => el("p", null, line))),
      el("div", { class: "wi-local-actions" },
        button(spec.confirmLabel, () => run(spec.name, spec.payload), {
          variant: spec.name === "disconnect" ? "danger" : "primary",
        }),
        button("取消", () => { pendingConfirm = null; render(); })));
  }

  function statusBox() {
    const nodes = [];
    if (loading) nodes.push(el("p", { class: "wi-sp-status", role: "status" }, "正在读取存储信息…"));
    if (loadError) nodes.push(el("p", { class: "wi-sp-status wi-sp-error", role: "alert" }, loadError));
    if (notice) {
      nodes.push(el("p", {
        class: "wi-sp-status" + (notice.isError ? " wi-sp-error" : ""),
        role: notice.isError ? "alert" : "status",
      }, notice.text));
    }
    return nodes.length ? el("div", { class: "wi-sp-status-box" }, ...nodes) : null;
  }

  function render() {
    const v = view();
    meta.textContent = summaryText(v);
    if (!body) return;
    body.replaceChildren(...[usageRow(v), uploadRow(v),
      pendingConfirm ? confirmBox() : null, statusBox()].filter(Boolean));
  }

  root.addEventListener("toggle", () => {
    if (!root.open) {
      pendingConfirm = null;
      body?.remove();
      body = null;
    } else if (!body) {
      body = el("div", { class: "wi-sp-body" });
      root.append(body);
      render();
      playAnim(body, "slide");
    }
  });
  refresh();
  return { element: root, refresh };
}

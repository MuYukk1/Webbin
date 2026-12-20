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
  "recount", "configure", "sync", "moveToAccount", "pause", "resume", "retry", "disconnect",
]);

const PENDING_TEXT = {
  recount: "正在重新核算…",
  configure: "正在调起外部配置…",
  sync: "正在同步云端…",
  moveToAccount: "正在上传本地条目…",
  pause: "正在暂停同步…",
  resume: "正在继续同步…",
  retry: "正在重试失败项…",
  disconnect: "正在断开连接并清理云端缓存…",
};

const DONE_TEXT = {
  recount: "已重新核算用量。",
  configure: "已调起外部配置。",
  sync: "已与云端同步。",
  moveToAccount: "已开始上传本地条目。",
  pause: "已暂停同步。",
  resume: "已继续同步。",
  retry: "已开始重试失败项。",
  disconnect: "已断开连接并清理云端缓存，本机条目已保留。",
};

const ACTION_LABELS = {
  recount: "重新核算",
  configure: "调起外部配置",
  sync: "立即同步",
  moveToAccount: "上传本地条目",
  pause: "暂停同步",
  resume: "继续同步",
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

export function createStoragePanel({ getInfo, action, extension, inlineConfig, makeButton, playAnim, onChanged } = {}) {
  if (typeof getInfo !== "function") throw new TypeError("createStoragePanel 需要 getInfo 函数");
  if (typeof action !== "function") throw new TypeError("createStoragePanel 需要 action 函数");
  const doc = globalThis.document;
  if (!doc || typeof doc.createElement !== "function") throw new TypeError("createStoragePanel 需要浏览器 DOM 环境");
  const isExtension = extension === true;
  const useInlineConfig = inlineConfig === true;

  let info = null;
  let loadError = "";
  let loading = true;
  let busy = "";
  let notice = null;
  let pendingConfirm = null;
  let readSeq = 0;
  let draftEndpoint = null;
  let draftToken = "";
  let showToken = false;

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
  root.append(el("summary", null, el("span", null, "存储与同步"), meta));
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
    node.disabled = Boolean((busy && !options.allowBusy) || options.disabled);
    return node;
  };

  const view = () => {
    const src = info && typeof info === "object" ? info : {};
    const byKind = src.byKind && typeof src.byKind === "object" ? src.byKind : null;
    return {
      count: toNumber(src.count),
      bytes: toNumber(src.bytes),
      byKind,
      localCount: toNumber(src.localCount) ?? 0,
      localBytes: toNumber(src.localBytes) ?? 0,
      localIds: Array.isArray(src.localIds) ? src.localIds : [],
      accountCount: toNumber(src.accountCount) ?? 0,
      pending: toNumber(src.pending) ?? 0,
      pendingBytes: toNumber(src.pendingBytes) ?? 0,
      unsyncedCount: toNumber(src.unsyncedCount) ?? 0,
      session: src.session,
      failed: toNumber(src.failed) ?? 0,
      failures: Array.isArray(src.failures) ? src.failures : [],
      waitMs: toNumber(src.waitMs) ?? 0,
      connected: src.connected === true,
      endpoint: safeEndpoint(src.endpoint),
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

  function run(name, payload) {
    if (busy) return Promise.resolve();
    if (!ALLOWED_ACTIONS.has(name)) {
      notice = { text: `不支持的操作：${name}`, isError: true };
      render();
      return Promise.resolve();
    }
    busy = name;
    pendingConfirm = null;
    notice = {
      text: name === "configure" && useInlineConfig ? "正在验证并连接 Cloudflare…" : PENDING_TEXT[name],
      isError: false,
    };
    render();
    return Promise.resolve()
      .then(() => action(name, info?.session && !["configure", "recount"].includes(name)
        ? { ...payload, session: info.session } : payload))
      .then(() => {
        busy = "";
        if ((name === "configure" && useInlineConfig) || name === "disconnect") {
          draftEndpoint = null;
          draftToken = "";
          showToken = false;
        }
        notice = {
          text: name === "configure" && useInlineConfig ? "已验证并连接 Cloudflare 账号。" : DONE_TEXT[name],
          isError: false,
        };
        if (["configure", "sync", "moveToAccount", "disconnect"].includes(name)) onChanged?.();
        return refresh();
      })
      .catch((error) => {
        busy = "";
        const label = name === "configure" && useInlineConfig ? "连接 Cloudflare " : ACTION_LABELS[name];
        notice = { text: `${label}失败：${message(error)}`, isError: true };
        render();
      });
  }

  function ask(spec) {
    if (busy) return;
    pendingConfirm = spec;
    notice = null;
    render();
    body?.querySelector?.(".wi-sp-confirm")?.scrollIntoView?.({ block: "nearest" });
  }

  const moveSpec = (v) => ({
    name: "moveToAccount",
    payload: { ids: v.localIds, session: v.session },
    title: "确认上传本地条目",
    lines: [
      `将把 ${v.localIds.length} 条本机条目（约 ${formatBytes(v.localBytes)}）上传到 ${v.endpoint}。`,
      "上传后归入云端多端统一管理，同名分组会自动合并。",
      "若网络暂时异常，资料会安全保留在待同步队列中，不会丢失。",
    ],
    confirmLabel: "确认上传",
  });

  const retrySpec = (v) => ({
    name: "retry",
    payload: undefined,
    title: "确认重试失败项",
    lines: [
      `将重新同步 ${formatCount(v.failed)} 条失败的任务。`,
      "已经同步成功的条目不会重复上传。",
    ],
    confirmLabel: "确认重试",
  });

  const disconnectSpec = (v) => ({
    name: "disconnect",
    payload: { keepUnsynced: true },
    title: "确认断开连接",
    lines: [
      "断开后将退出当前云端账号，并清理本机上的云端账号缓存（云端资料完好保留，重连即可恢复）。",
      "仅本机资料全部保留，不受影响。",
      ...(v.unsyncedCount > 0
        ? [`当前有 ${formatCount(v.unsyncedCount)} 条离线新收藏尚未上传，断开后将自动转存回「仅本机」保留。`]
        : []),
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
    else if (v.connected && v.pending) parts.push(`待同步 ${formatCount(v.pending)} 条`);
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
          button("刷新", () => refresh(), { title: "更新用量和同步进度" }))),
      breakdown.length ? el("ul", { class: "wi-sp-kinds" }, ...breakdown) : null,
      el("p", { class: "wi-sp-note" }, `估算 ${bytes || "—"}，不等于设备实际磁盘占用。`));
  }

  function inlineConfigForm(v) {
    const endpointInput = el("input", {
      type: "url",
      class: "wi-sp-input",
      autocomplete: "off",
      name: "wi-cf-endpoint",
      placeholder: "https://webbin.xxx.workers.dev",
      "aria-label": "Worker 地址",
    });
    endpointInput.value = draftEndpoint !== null ? draftEndpoint : (v.endpoint || "");
    endpointInput.disabled = Boolean(busy);
    endpointInput.addEventListener("input", () => { draftEndpoint = endpointInput.value; });

    const tokenInput = el("input", {
      type: showToken ? "text" : "password",
      class: "wi-sp-input wi-sp-pwd",
      autocomplete: "new-password",
      name: "wi-cf-token",
      placeholder: v.connected ? "已保存（更换时填写）" : "部署 Worker 时设置的 TOKEN",
      "aria-label": "鉴权 Token",
    });
    tokenInput.value = draftToken;
    tokenInput.disabled = Boolean(busy);
    tokenInput.addEventListener("input", () => { draftToken = tokenInput.value; });

    const eyeBtn = el("button", {
      type: "button",
      class: "wi-sp-eye",
      title: showToken ? "隐藏 Token" : "显示 Token",
      "aria-label": showToken ? "隐藏 Token" : "显示 Token",
      "aria-pressed": String(showToken),
    }, showToken ? "隐藏" : "显示");
    eyeBtn.disabled = Boolean(busy);
    eyeBtn.addEventListener("click", (event) => {
      if (event?.isTrusted === false) return;
      showToken = !showToken;
      tokenInput.type = showToken ? "text" : "password";
      eyeBtn.textContent = showToken ? "隐藏" : "显示";
      eyeBtn.setAttribute("aria-pressed", String(showToken));
      eyeBtn.title = showToken ? "隐藏 Token" : "显示 Token";
    });

    const submit = () => {
      const rawUrl = (draftEndpoint !== null ? draftEndpoint : (v.endpoint || "")).trim().replace(/\/+$/, "");
      if (!rawUrl) {
        notice = { text: "请输入 Worker 地址（如 https://webbin.xxx.workers.dev）", isError: true };
        render();
        return;
      }
      let target;
      try {
        target = new URL(/^https?:\/\//i.test(rawUrl) ? rawUrl : "https://" + rawUrl);
      } catch {
        target = null;
      }
      const isLoopback = target && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
      if (!target || (target.protocol !== "https:" && !(isLoopback && target.protocol === "http:")) || target.username || target.password || target.pathname !== "/" || target.search || target.hash) {
        notice = { text: "请输入有效的 HTTPS Worker 根地址（不要带路径或查询参数）", isError: true };
        render();
        return;
      }
      const rawToken = draftToken.trim();
      if (!rawToken) {
        notice = { text: "请输入 Worker 鉴权 Token", isError: true };
        render();
        return;
      }
      run("configure", { endpoint: target.origin, token: rawToken });
    };

    const formGrid = el("div", { class: "wi-ai-grid wi-sp-config-form" },
      el("div", { class: "wi-sp-field" },
        el("span", { class: "wi-sp-field-label" }, "Worker 地址"),
        endpointInput),
      el("div", { class: "wi-sp-field" },
        el("span", { class: "wi-sp-field-label" }, "鉴权 Token"),
        el("div", { class: "wi-sp-pwd-wrap" }, tokenInput, eyeBtn)));

    return { formGrid, submit };
  }

  function accountRow(v) {
    const lines = [];
    const actions = el("div", { class: "wi-local-actions" });
    if (v.connected) {
      const state = v.paused ? "同步已暂停" : v.running ? "正在同步…" : "已连接 Cloudflare";
      lines.push(el("p", null, [state, v.endpoint].filter(Boolean).join(" · ")));
      const parts = [`云端条目 ${formatCount(v.accountCount)} 条`];
      if (v.localCount > 0) parts.push(`本机条目 ${formatCount(v.localCount)} 条`);
      if (v.pending > 0) parts.push(`待同步 ${formatCount(v.pending)} 条`);
      lines.push(el("p", null, parts.join(" · ")));
    } else {
      lines.push(el("p", null, "未连接，收藏仅保存在本机。"));
    }
    if (v.failed) lines.push(el("p", { class: "wi-sp-error" }, `${formatCount(v.failed)} 条同步失败，可重试。`));
    if (v.lastError) lines.push(el("p", { class: "wi-sp-error" }, `最近错误：${v.lastError}`));
    if (v.connected && v.waitMs > 0 && v.pending) {
      lines.push(el("p", null, `同步间隔中，约 ${Math.ceil(v.waitMs / 1000)} 秒后再试。`));
    }
    if (v.failed && v.failures.length) {
      lines.push(el("details", null,
        el("summary", null, "查看失败项（最多 5 条）"),
        ...v.failures.map((row) => el("p", null, [row.title, row.reason].join(" · ")))));
    }
    if (v.warning) lines.push(el("p", { class: "wi-sp-error" }, v.warning));

    if (useInlineConfig) {
      const { formGrid, submit } = inlineConfigForm(v);
      if (v.connected) {
        lines.push(el("p", { class: "wi-sp-hint" }, isExtension
          ? "新收藏自动归入当前账号并多端同步；扩展可在后台继续同步。"
          : "新收藏自动归入当前账号并多端同步；关闭网页会暂停队列，重开面板自动恢复。"));
      }
      actions.className = "wi-local-actions wi-sp-upload-actions";
      actions.append(button(v.connected ? "保存并连接" : "连接 Cloudflare", submit, {
        variant: (!v.connected || v.localIds.length === 0) ? "primary" : undefined,
        title: "验证 Worker 地址与 Token 并连接",
      }));
      if (v.connected) {
        actions.append(button("立即同步", () => run("sync"), { title: "拉取云端更新并继续发送待同步任务" }));
        if (v.localIds.length > 0) {
          actions.append(button(`上传本地条目（${v.localIds.length}）`, () => ask(moveSpec(v)), {
            variant: "primary",
            title: "将本机条目上传到云端统一管理",
          }));
        }
        if (v.paused) actions.append(button("继续同步", () => run("resume")));
        else if (v.running || v.pending) actions.append(button("暂停同步", () => run("pause")));
        if (v.failed) actions.append(button("重试失败项", () => ask(retrySpec(v))));
        actions.append(button("断开连接", () => ask(disconnectSpec(v)), { variant: "danger" }));
      }
      return el("section", { class: "wi-local-row wi-sp-section" },
        el("h3", null, "Cloudflare"),
        el("div", { class: "wi-sp-upload-meta" }, ...lines),
        formGrid,
        actions);
    }

    if (v.connected) {
      lines.push(el("p", { class: "wi-sp-hint" }, isExtension
        ? "新收藏自动归入当前账号并多端同步；扩展可在后台继续同步。"
        : "新收藏自动归入当前账号并多端同步；关闭网页会暂停队列，重开面板自动恢复。"));
      actions.append(button("立即同步", () => run("sync"), { title: "拉取云端更新并继续发送待同步任务" }));
      if (v.localIds.length > 0) {
        actions.append(button(`上传本地条目（${v.localIds.length}）`, () => ask(moveSpec(v)), {
          variant: "primary",
          title: "将本机条目上传到云端统一管理",
        }));
      }
      if (v.paused) actions.append(button("继续同步", () => run("resume")));
      else if (v.running || v.pending) actions.append(button("暂停同步", () => run("pause")));
      if (v.failed) actions.append(button("重试失败项", () => ask(retrySpec(v))));
    }

    const connection = v.connected ? el("div", { class: "wi-local-actions wi-sp-upload-actions" }) : actions;
    connection.append(button("配置 Cloudflare", () => run("configure"), {
      variant: v.connected ? undefined : "primary", title: "打开连接设置",
    }));
    if (v.connected) {
      connection.append(button("断开连接", () => ask(disconnectSpec(v)), { variant: "danger" }));
    }

    if (!v.connected && !v.failed && !v.lastError && !v.warning) {
      return el("section", { class: "wi-local-row wi-sp-section" },
        el("div", { class: "wi-sp-head" },
          el("div", null, el("h3", null, "Cloudflare"), ...lines),
          actions));
    }
    actions.className = "wi-local-actions wi-sp-upload-actions";
    return el("section", { class: "wi-local-row wi-sp-section" },
      el("h3", null, "Cloudflare"),
      el("div", { class: "wi-sp-upload-meta" }, ...lines),
      actions,
      v.connected ? connection : null);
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
    body.replaceChildren(...[
      usageRow(v),
      accountRow(v),
      pendingConfirm ? confirmBox() : null,
      statusBox(),
    ].filter(Boolean));
  }

  root.addEventListener("toggle", () => {
    if (!root.open) {
      pendingConfirm = null;
      draftToken = "";
      showToken = false;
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

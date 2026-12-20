import { createMcpBridgeClient } from "./mcp-handler.js";

let service = null;
const pending = new Map();
const internalPending = new Map();

// 按需惰性启动业务 Worker：仅在打开面板或真正收到 MCP 业务/云端凭据请求时才加载 IndexedDB 与采集路由
function getService() {
  if (service) return service;
  service = new Worker("local-service.js");
  service.onmessage = ({ data: { id, result, error } }) => {
    const internal = internalPending.get(id);
    if (internal) {
      internalPending.delete(id);
      if (error) internal.reject(new Error(error));
      else internal.resolve(result);
      return;
    }
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    request.requests.delete(request.clientId);
    request.port.postMessage({ id: request.clientId, result, error });
    // Cloudflare 账号连接、切换或断开成功后，立刻同步/清理 MCP 云端兜底凭据（防止残留旧账号权限）
    if (!error && request.notifyCloudChange) {
      mcp.syncCloudFallback().catch(() => {});
    }
  };
  return service;
}

function serviceCall(request, { signal, settingsPage = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("已取消")); return; }
    const id = crypto.randomUUID();
    const worker = getService();
    const onAbort = () => {
      if (!internalPending.has(id)) return;
      internalPending.delete(id);
      worker.postMessage({ id, cancel: true });
      reject(new Error("已取消"));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    internalPending.set(id, {
      resolve: (val) => { signal?.removeEventListener?.("abort", onAbort); resolve(val); },
      reject: (err) => { signal?.removeEventListener?.("abort", onAbort); reject(err); },
    });
    worker.postMessage({ id, request, settingsPage });
  });
}

const mcp = createMcpBridgeClient({
  serviceCall,
  version: chrome.runtime.getManifest?.().version || "0.12.0",
  onPersistConfig: (cfg) =>
    chrome.runtime.sendMessage({ type: "webbin-local/mcp-persist", config: cfg }).catch(() => {}),
});

// Offscreen 文档不可直接访问 chrome.storage，由 background Service Worker 负责持久化
chrome.runtime.sendMessage({ type: "webbin-local/mcp-load-config" })
  .then((reply) => {
    if (reply?.config) return mcp.applyConfig(reply.config);
  })
  .catch(() => {});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === "webbin-local/offscreen-mcp-status") {
    respond({ ok: true, status: mcp.getStatus() });
    return false;
  }
  if (message?.type === "webbin-local/offscreen-mcp-pair") {
    mcp.pairWithCode(message.payload)
      .then((res) => respond(res))
      .catch((err) => respond({ error: err.message }));
    return true;
  }
  if (message?.type === "webbin-local/offscreen-mcp-apply") {
    mcp.applyConfig(message.config)
      .then((res) => respond(res))
      .catch((err) => respond({ error: err.message }));
    return true;
  }
  if (message?.type === "webbin-local/offscreen-mcp-revoke") {
    mcp.revoke()
      .then((res) => respond(res))
      .catch((err) => respond({ error: err.message }));
    return true;
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "webbin-local" || port.sender?.id !== chrome.runtime.id) return;
  const settingsPage = port.sender.url?.split("#")[0] === chrome.runtime.getURL("settings.html");
  const requests = new Map();
  function cancel(clientId) {
    const id = requests.get(clientId);
    if (!id) return;
    requests.delete(clientId);
    pending.delete(id);
    if (service) service.postMessage({ id, cancel: true });
  }
  port.onMessage.addListener(({ id: clientId, cancel: cancelled, request }) => {
    if (cancelled) { cancel(clientId); return; }
    if (typeof clientId !== "string" || requests.has(clientId)) return;
    const id = crypto.randomUUID();
    const notifyCloudChange = request?.type === "library" && ["configure", "disconnect"].includes(request?.name);
    requests.set(clientId, id);
    pending.set(id, { port, clientId, requests, notifyCloudChange });
    getService().postMessage({ id, request, settingsPage });
  });
  port.onDisconnect.addListener(() => {
    for (const clientId of requests.keys()) cancel(clientId);
  });
});

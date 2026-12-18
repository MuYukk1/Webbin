import routes from "../../index.js";
import { createLocalStore } from "./local-store.js";

import { createLibrary } from "../../userscript/src/core/library.js";

const library = createLibrary(createLocalStore(), async (endpoint, token, path, body) => {
  const response = await fetch(endpoint + path, {
    method: body ? "POST" : "GET", redirect: "error", credentials: "omit",
    headers: {"content-type":"application/json","x-token":token},
    body: body ? JSON.stringify(body) : undefined, signal:AbortSignal.timeout(30000),
  });
  return {status:response.status, retryAfter:response.headers.get("retry-after"), data:await response.json().catch(() => ({}))};
});
const INTERNAL_TOKEN = "extension-internal";
const running = new Map();
let writes = Promise.resolve();

function webUrl(value) {
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("请输入有效的 HTTP 或 HTTPS 地址。");
  }
  return url;
}

function write(run, signal) {
  const task = writes.then(() => { signal.throwIfAborted(); return run(); });
  writes = task.catch(() => {});
  return task;
}

async function run(request, signal, settingsPage) {
  if (request.type === "resume") { library.uploads.kick(); return true; }
  if (request.type === "info") return library.info();
  if (request.type === "backup-plan") return library.backupPlan();
  if (request.type === "backup") return library.backup(request.volume);
  if (request.type === "restore") return write(() => library.restore(request.backup), signal);
  if (request.type === "library") {
    if (request.name === "configure" && !settingsPage) throw new Error("请在扩展设置页配置 Worker。");
    return library.action(request.name, request.payload);
  }
  if (request.type === "mcp-cloud-creds") {
    if (!settingsPage) throw new Error("仅限扩展内部授权读取云端兜底配置。");
    const cfg = await library.uploads.config();
    if (!cfg?.endpoint || !cfg?.token) return null;
    return { endpoint: cfg.endpoint, token: cfg.token };
  }
  if (request.type === "web") {
    const url = webUrl(request.url);
    const method = request.method || "GET";
    if (!["GET", "HEAD"].includes(method)) throw new Error("此网页请求方法不可用。");
    const response = await fetch(url, { method, credentials: "include", signal });
    return { status: response.status, responseText: await response.text(), finalUrl: response.url };
  }
  if (request.type !== "api" || typeof request.path !== "string" || !request.path.startsWith("/api/")) {
    throw new Error("无法识别本地请求。");
  }
  const url = new URL(request.path, "https://webbin.local");
  const method = request.method;
  if (url.origin !== "https://webbin.local" || !/^\/api\/(?:items?|save|groups?|kb|settings|models|summarize|chat|status)(?:\/|$)/.test(url.pathname)) {
    throw new Error("不支持的本地接口。");
  }
  if (url.pathname === "/api/settings" && method === "POST") {
    if (!settingsPage) throw new Error("请在扩展设置页保存 AI 配置。");
    if (request.body?.api_base) webUrl(request.body.api_base);
  }
  const isCollectionRoute = /^\/api\/(?:save|items|item\/[a-f0-9]+|groups|group\/assign|kb\/metadata)$/.test(url.pathname);
  const handle = async () => {
    if (isCollectionRoute) {
      return library.api(method, url.pathname + url.search, request.body || {});
    }
    const response = await routes.fetch(new Request(url, {
      method, signal,
      headers: { "content-type": "application/json", "x-token": INTERNAL_TOKEN },
      body: request.body == null ? undefined : JSON.stringify(request.body),
    }), {
      KV: library.kv, TOKEN: INTERNAL_TOKEN,
      fetch: (address, options) => fetch(webUrl(address), { ...options, credentials: "omit", redirect: "error", signal }),
    });
    const data = await response.json();
    if (!response.ok || data.error) throw new Error(data.error?.message || data.error || `请求失败 (${response.status})`);
    return data;
  };
  return method !== "GET" && !["/api/chat", "/api/models"].includes(url.pathname)
    ? write(handle, signal) : handle();
}

self.onmessage = async ({ data: { id, request, cancel, settingsPage } }) => {
  if (cancel) { running.get(id)?.abort(); return; }
  const controller = new AbortController();
  running.set(id, controller);
  try {
    self.postMessage({ id, result: await run(request, controller.signal, settingsPage) });
  } catch (error) {
    self.postMessage({ id, error: String(error.message || error).slice(0, 300) });
  } finally {
    running.delete(id);
  }
};

import { randomUUID } from "node:crypto";
import http from "node:http";
import {
  clearCloudFallback,
  consumeOneTimePairCode,
  ensureConfig,
  loadConfig,
  revokeAllAuth,
  saveCloudFallback,
} from "./config.mjs";
import { createCloudFallback } from "./cloud-fallback.mjs";
import { safeEqual, upgradeWebSocket } from "./ws.mjs";

export const VERSION = "0.12.1";
const HEARTBEAT_MS = 20000;
const AUTH_TIMEOUT_MS = 5000;
const RPC_TIMEOUT_MS = 180000;

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) { reject(new Error("请求体过大")); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(new Error("无效 JSON")); }
    });
    req.on("error", reject);
  });
}

export async function startBridgeServer({
  configDir,
  port: portOverride,
  fetchImpl,
  rpcTimeoutMs = RPC_TIMEOUT_MS,
  waitForExtensionMs = 0,
  pairingOnly = false,
  onPaired,
} = {}) {
  let cfg = ensureConfig(configDir);
  const listenPort = portOverride !== undefined ? portOverride : cfg.port;
  const fallback = createCloudFallback(() => loadConfig(configDir) || cfg, fetchImpl);

  const startedAt = Date.now();
  let extConn = null;
  let extInfo = { connected: false, version: "", connectedAt: 0 };
  const activeCalls = new Map(); // id -> AbortController (covers BOTH connect-wait AND execution!)
  const pendingRpc = new Map();
  let extConnectWaiters = [];
  let closed = false;
  let pairDoneTimer = null;

  function resolveExtConnectWaiters(connected) {
    const list = extConnectWaiters;
    extConnectWaiters = [];
    for (const fn of list) {
      try { fn(connected); } catch {}
    }
  }

  function waitForExtensionConnect(timeoutMs, signal) {
    if (signal?.aborted) return Promise.reject(new Error("请求已取消"));
    if (extConn && !extConn.closed) return Promise.resolve(true);
    if (!timeoutMs || timeoutMs <= 0) return Promise.resolve(false);
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        extConnectWaiters = extConnectWaiters.filter((f) => f !== onConnected);
      };
      const onConnected = (ok) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (signal?.aborted) reject(new Error("请求已取消"));
        else resolve(ok);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("请求已取消"));
      };
      const timer = setTimeout(() => onConnected(false), timeoutMs);
      signal?.addEventListener?.("abort", onAbort, { once: true });
      extConnectWaiters.push(onConnected);
    });
  }

  function rejectAllPending(reason) {
    for (const [id, ctrl] of activeCalls.entries()) {
      try { ctrl.abort(new Error(reason)); } catch {}
      activeCalls.delete(id);
    }
    for (const [id, entry] of pendingRpc.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pendingRpc.delete(id);
    }
  }

  function cancelExtensionCall(id, reason = "请求已取消") {
    if (!id) return false;
    let found = false;
    const ctrl = activeCalls.get(id);
    if (ctrl) {
      found = true;
      try { ctrl.abort(new Error(reason)); } catch {}
      activeCalls.delete(id);
    }
    if (extConn && !extConn.closed) {
      extConn.send({ type: "cancel", id, reason });
    }
    const entry = pendingRpc.get(id);
    if (entry) {
      found = true;
      clearTimeout(entry.timer);
      pendingRpc.delete(id);
      entry.reject(new Error(reason));
    }
    return found;
  }

  function callExtension(method, params = {}, { id = randomUUID(), timeoutMs = rpcTimeoutMs, signal } = {}) {
    if (signal?.aborted) return Promise.reject(new Error("请求已取消"));
    if (!extConn || extConn.closed) {
      const err = new Error("浏览器扩展未连接。请确认 Chrome / Edge 已打开，并在 Webbin 扩展「设置 → 桌面 MCP 桥接」中已配对开启。");
      err.code = "EXTENSION_OFFLINE";
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!pendingRpc.has(id)) return;
        clearTimeout(timer);
        pendingRpc.delete(id);
        if (extConn && !extConn.closed) {
          extConn.send({ type: "cancel", id, reason: "请求已取消" });
        }
        reject(new Error("请求已取消"));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener?.("abort", onAbort);
        pendingRpc.delete(id);
        if (extConn && !extConn.closed) {
          extConn.send({ type: "cancel", id, reason: "bridge timeout" });
        }
        reject(new Error(`扩展执行 ${method} 超时`));
      }, timeoutMs);
      signal?.addEventListener?.("abort", onAbort, { once: true });
      pendingRpc.set(id, {
        resolve: (val) => { signal?.removeEventListener?.("abort", onAbort); resolve(val); },
        reject: (err) => { signal?.removeEventListener?.("abort", onAbort); reject(err); },
        timer,
      });
      const ok = extConn.send({ type: "request", id, method, params });
      if (!ok) {
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        pendingRpc.delete(id);
        reject(new Error("发送请求到浏览器扩展失败"));
      }
    });
  }

  async function dispatch(method, params = {}, opts = {}) {
    const id = opts.id || randomUUID();
    const callCtrl = new AbortController();
    const outerSignal = opts.signal;
    const onOuterAbort = () => callCtrl.abort(outerSignal.reason || new Error("请求已取消"));
    if (outerSignal?.aborted) throw new Error("请求已取消");
    outerSignal?.addEventListener?.("abort", onOuterAbort, { once: true });
    activeCalls.set(id, callCtrl);

    try {
      cfg = loadConfig(configDir) || cfg;
      // 刚启动阶段短暂等待扩展完成握手；若期间被 AI 取消，立即终止等待且绝不下发扩展
      if ((!extConn || extConn.closed) && cfg.deviceToken && waitForExtensionMs > 0) {
        const elapsed = Date.now() - startedAt;
        const remain = Math.max(0, Math.min(waitForExtensionMs, waitForExtensionMs + 2000 - elapsed));
        if (remain > 0) await waitForExtensionConnect(remain, callCtrl.signal);
      }
      if (callCtrl.signal.aborted) throw new Error("请求已取消");

      if (method === "webbin_status") {
        return {
          bridge_version: VERSION,
          port: server.address()?.port || listenPort,
          paired: Boolean(cfg.deviceToken),
          extension_connected: Boolean(extConn && !extConn.closed),
          extension_version: extInfo.version || null,
          cloud_fallback_enabled: Boolean(cfg.cloudFallback?.enabled),
        };
      }

      const canFallback = ["list_groups", "search_saved", "read_saved"].includes(method);
      if (!extConn || extConn.closed) {
        if (canFallback && cfg.cloudFallback?.enabled) {
          if (method === "list_groups") return await fallback.listGroups(callCtrl.signal);
          if (method === "search_saved") return await fallback.searchSaved(params, callCtrl.signal);
          if (method === "read_saved") return await fallback.readSaved(params, callCtrl.signal);
        }
        throw new Error(
          canFallback
            ? "浏览器扩展未连接，且未开启关浏览器云端只读兜底。请打开浏览器并启用 Webbin 扩展的「桌面 MCP 桥接」。"
            : "浏览器扩展未连接。网页与 B 站实时抓取需要打开浏览器并启用 Webbin 扩展的「桌面 MCP 桥接」。"
        );
      }

      return await callExtension(method, params, { ...opts, id, signal: callCtrl.signal });
    } finally {
      outerSignal?.removeEventListener?.("abort", onOuterAbort);
      activeCalls.delete(id);
    }
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    cfg = loadConfig(configDir) || cfg;

    // 仅本机可访问的轻量运行状态（不含任何凭据或端点）
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200);
      res.end(JSON.stringify({
        ok: true,
        version: VERSION,
        paired: Boolean(cfg.deviceToken),
        extensionConnected: Boolean(extConn && !extConn.closed),
        extensionVersion: extInfo.version || null,
        cloudFallbackEnabled: Boolean(cfg.cloudFallback?.enabled),
      }));
      return;
    }

    const token = String(req.headers["x-bridge-token"] || "");
    if (!cfg.deviceToken || !safeEqual(token, cfg.deviceToken)) {
      res.writeHead(401);
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return;
    }

    if (req.method === "POST" && req.url === "/revoke") {
      cfg = revokeAllAuth(configDir);
      if (extConn && !extConn.closed) {
        extConn.send({ type: "auth_error", error: "本机 MCP 授权已撤销，请重新配对。" });
        extConn.close(4003, "revoked by cli");
      }
      extConn = null;
      extInfo = { connected: false, version: "", connectedAt: 0 };
      rejectAllPending("本机 MCP 授权已撤销");
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "POST" && req.url === "/cancel") {
      try {
        const body = await readJsonBody(req);
        const cancelled = cancelExtensionCall(body.id, String(body.reason || "请求已取消"));
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, cancelled }));
      } catch (err) {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === "POST" && req.url === "/rpc") {
      const reqCtrl = new AbortController();
      res.on("close", () => { if (!res.writableEnded) reqCtrl.abort(new Error("客户端连接已断开")); });
      try {
        const body = await readJsonBody(req);
        const result = await dispatch(body.method, body.params || {}, {
          id: body.id || randomUUID(),
          signal: reqCtrl.signal,
        });
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        if (!res.writableEnded) {
          res.writeHead(err.code === "EXTENSION_OFFLINE" ? 503 : 400);
          res.end(JSON.stringify({ ok: false, error: err.message || String(err) }));
        }
      }
      return;
    }

    res.writeHead(404);
    res.end(JSON.stringify({ ok: false, error: "not found" }));
  });

  server.on("upgrade", (req, socket) => {
    const origin = String(req.headers.origin || "");
    if (origin && !/^(?:chrome-extension|moz-extension):\/\//i.test(origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    if ((req.url || "").split("?")[0] !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const conn = upgradeWebSocket(req, socket);
    if (!conn) return;

    let authed = false;
    let lastPong = Date.now();
    const authTimer = setTimeout(() => {
      if (!authed && !conn.closed) conn.close(4001, "auth timeout");
    }, AUTH_TIMEOUT_MS);

    conn.onPong(() => { lastPong = Date.now(); });
    conn.onMessage((raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }

      if (!authed) {
        cfg = loadConfig(configDir) || cfg;

        // 1. 一次性 8 位数字配对码交换长期 deviceToken（5 分钟有效、单次消费、限 5 次试错）
        if (msg?.type === "pair") {
          const res = consumeOneTimePairCode(msg.code, configDir);
          clearTimeout(authTimer);
          if (!res.ok) {
            conn.send({ type: "pair_error", error: res.error });
            conn.close(4003, "invalid pair code");
            return;
          }
          cfg = res.config;
          authed = true;
          if (extConn && extConn !== conn && !extConn.closed) {
            extConn.close(4000, "replaced by newer extension session");
          }
          extConn = conn;
          extInfo = { connected: true, version: String(msg.version || ""), connectedAt: Date.now() };
          conn.send({
            type: "pair_ok",
            deviceToken: res.deviceToken,
            version: VERSION,
            cloudFallbackEnabled: false,
          });
          resolveExtConnectWaiters(true);
          if (pairingOnly) {
            pairDoneTimer = setTimeout(() => onPaired?.(), 1500);
          }
          return;
        }

        // 2. 已配对扩展使用内部长期 deviceToken 重连
        if (msg?.type !== "auth" || !cfg.deviceToken || !safeEqual(msg.token, cfg.deviceToken)) {
          clearTimeout(authTimer);
          conn.send({ type: "auth_error", error: "设备授权无效或已撤销，请重新生成一次性配对码配对。" });
          conn.close(4003, "invalid token");
          return;
        }
        clearTimeout(authTimer);
        authed = true;
        if (extConn && extConn !== conn && !extConn.closed) {
          extConn.close(4000, "replaced by newer extension session");
        }
        extConn = conn;
        extInfo = { connected: true, version: String(msg.version || ""), connectedAt: Date.now() };
        conn.send({ type: "auth_ok", version: VERSION, cloudFallbackEnabled: Boolean(cfg.cloudFallback?.enabled) });
        resolveExtConnectWaiters(true);
        return;
      }

      if (msg?.type === "pong" || msg?.type === "ping") {
        lastPong = Date.now();
        if (msg.type === "ping") conn.send({ type: "pong" });
        return;
      }

      if (msg?.type === "cloud_fallback") {
        try {
          cfg = msg.enabled
            ? saveCloudFallback({ enabled: true, endpoint: msg.endpoint, token: msg.token }, configDir)
            : clearCloudFallback(configDir);
          conn.send({ type: "cloud_fallback_ack", ok: true, enabled: Boolean(cfg.cloudFallback?.enabled) });
          if (pairingOnly && pairDoneTimer) {
            clearTimeout(pairDoneTimer);
            pairDoneTimer = setTimeout(() => onPaired?.(), 200);
          }
        } catch (err) {
          conn.send({ type: "cloud_fallback_ack", ok: false, error: String(err?.message || err) });
        }
        return;
      }

      if (msg?.type === "revoke") {
        cfg = revokeAllAuth(configDir);
        conn.send({ type: "revoked", ok: true });
        conn.close(1000, "revoked by user");
        return;
      }

      if (msg?.type === "response" && typeof msg.id === "string") {
        const entry = pendingRpc.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        pendingRpc.delete(msg.id);
        if (msg.error) entry.reject(new Error(String(msg.error)));
        else entry.resolve(msg.result);
      }
    });

    conn.onClose(() => {
      clearTimeout(authTimer);
      if (extConn === conn) {
        extConn = null;
        extInfo = { connected: false, version: "", connectedAt: 0 };
        rejectAllPending("浏览器扩展已断开连接");
      }
    });

    const hb = setInterval(() => {
      if (conn.closed) { clearInterval(hb); return; }
      if (Date.now() - lastPong > HEARTBEAT_MS * 3) {
        clearInterval(hb);
        conn.close(4002, "heartbeat timeout");
        return;
      }
      conn.ping();
    }, HEARTBEAT_MS);
    hb.unref?.();
    conn.onClose(() => clearInterval(hb));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const close = () => new Promise((resolve) => {
    if (closed) { resolve(); return; }
    closed = true;
    if (pairDoneTimer) { clearTimeout(pairDoneTimer); pairDoneTimer = null; }
    resolveExtConnectWaiters(false);
    if (extConn && !extConn.closed) extConn.close(1000, "bridge shutting down");
    rejectAllPending("桥接服务已关闭");
    server.close(() => resolve());
    server.closeAllConnections?.();
  });

  return {
    port: server.address().port,
    server,
    getConfig: () => loadConfig(configDir) || cfg,
    dispatch,
    cancelExtensionCall,
    close,
  };
}

export async function probeBridge(cfg) {
  const port = Number(cfg?.port) || 21891;
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

function isReadOnlyMethod(method, params) {
  if ([
    "webbin_status", "list_groups", "search_saved", "read_saved",
    "get_video_info", "list_up_videos", "get_batch_status",
    "read_batch_results", "read_batch_item",
  ].includes(method)) return true;
  if (["extract_article", "get_subtitle", "get_comments"].includes(method)) {
    return params?.save !== true;
  }
  return false;
}

// 单进程模式：优先在当前 MCP Server 进程内直接绑定端口持有扩展连接；
// 若已有另一个 AI 客户端占用了端口，则透明代理到主客户端并在主客户端退出时自动接管。
export async function acquireBridgeHost({ configDir, port, waitForExtensionMs = 5000 } = {}) {
  const cfg = ensureConfig(configDir);
  const targetPort = port !== undefined ? port : cfg.port;
  let primary = null;

  async function tryBindPrimary() {
    try {
      primary = await startBridgeServer({ configDir, port: targetPort, waitForExtensionMs });
      return true;
    } catch (err) {
      if (err?.code === "EADDRINUSE") return false;
      throw err;
    }
  }

  await tryBindPrimary();

  async function proxyDispatch(method, params, { id = randomUUID(), signal } = {}) {
    const latest = loadConfig(configDir) || cfg;
    if (!latest.deviceToken) {
      if (method === "webbin_status") {
        const h = await probeBridge({ port: targetPort });
        return {
          bridge_version: h?.version || VERSION,
          port: targetPort,
          paired: false,
          extension_connected: false,
          extension_version: null,
          cloud_fallback_enabled: false,
        };
      }
      throw new Error("尚未完成设备配对。请运行 npx -y webbin-mcp --pair 获取一次性配对码并在扩展面板完成配对。");
    }
    const timeoutSignal = AbortSignal.timeout(RPC_TIMEOUT_MS + 5000);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const resp = await fetch(`http://127.0.0.1:${targetPort}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bridge-token": latest.deviceToken },
      body: JSON.stringify({ id, method, params }),
      signal: combined,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) throw new Error(data.error || `桥接调用失败 (HTTP ${resp.status})`);
    return data.result;
  }

  return {
    get isPrimary() { return Boolean(primary); },
    get port() { return primary ? primary.port : targetPort; },
    async dispatch(method, params = {}, opts = {}) {
      if (primary) return primary.dispatch(method, params, opts);
      try {
        return await proxyDispatch(method, params, opts);
      } catch (err) {
        if (opts.signal?.aborted) throw new Error("请求已取消");
        // 主客户端可能刚刚退出：尝试立刻接管为主进程；仅只读工具允许自动重试，写入工具禁止重试以防重复写入
        if (await tryBindPrimary()) {
          if (isReadOnlyMethod(method, params)) {
            return primary.dispatch(method, params, opts);
          }
          throw new Error("主 Webbin MCP 进程在执行写入期间退出，当前进程已接管；为避免重复保存，请先查询收藏或任务状态确认后再决定是否重试。");
        }
        throw err;
      }
    },
    async cancel(id, reason = "AI 请求已取消") {
      if (primary) return primary.cancelExtensionCall(id, reason);
      const latest = loadConfig(configDir);
      if (!latest?.deviceToken) return false;
      try {
        const resp = await fetch(`http://127.0.0.1:${targetPort}/cancel`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-bridge-token": latest.deviceToken },
          body: JSON.stringify({ id, reason }),
          signal: AbortSignal.timeout(1500),
        });
        return resp.ok;
      } catch {
        return false;
      }
    },
    async close() {
      if (primary) {
        const p = primary;
        primary = null;
        await p.close();
      }
    },
  };
}

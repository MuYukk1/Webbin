import { randomUUID } from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { clearCloudFallback, ensureConfig, loadConfig, rotatePairToken, saveCloudFallback } from "./config.mjs";
import { createCloudFallback } from "./cloud-fallback.mjs";
import { safeEqual, upgradeWebSocket } from "./ws.mjs";

const VERSION = "0.11.3";
export const PROTOCOL_VERSION = 2;
const HEARTBEAT_MS = 20000;
const AUTH_TIMEOUT_MS = 5000;
const RPC_TIMEOUT_MS = 180000;
const DEFAULT_IDLE_MS = 10 * 60 * 1000;
const DEFAULT_WAKE_WAIT_MS = 5000;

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
  idleTimeoutMs = 0,
  waitForExtensionMs = 0,
  onIdleExit,
} = {}) {
  let cfg = ensureConfig(configDir);
  const listenPort = portOverride !== undefined ? portOverride : cfg.port;
  const fallback = createCloudFallback(() => loadConfig(configDir) || cfg, fetchImpl);

  const startedAt = Date.now();
  let lastActivityAt = startedAt;
  let extConn = null;
  let extInfo = { connected: false, version: "", connectedAt: 0 };
  const pendingRpc = new Map();
  let extConnectWaiters = [];
  let closed = false;
  let idleTimer = null;

  function touchActivity() {
    lastActivityAt = Date.now();
  }

  function resolveExtConnectWaiters(connected) {
    const list = extConnectWaiters;
    extConnectWaiters = [];
    for (const fn of list) {
      try { fn(connected); } catch {}
    }
  }

  function waitForExtensionConnect(timeoutMs) {
    if (extConn && !extConn.closed) return Promise.resolve(true);
    if (!timeoutMs || timeoutMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok) => {
        clearTimeout(timer);
        extConnectWaiters = extConnectWaiters.filter((f) => f !== done);
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), timeoutMs);
      extConnectWaiters.push(done);
    });
  }

  function rejectAllPending(reason) {
    for (const [id, entry] of pendingRpc.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pendingRpc.delete(id);
    }
  }

  function cancelExtensionCall(id, reason = "请求已取消") {
    if (!id) return false;
    const entry = pendingRpc.get(id);
    if (extConn && !extConn.closed) {
      extConn.send({ type: "cancel", id, reason });
    }
    if (entry) {
      clearTimeout(entry.timer);
      pendingRpc.delete(id);
      entry.reject(new Error(reason));
      return true;
    }
    return false;
  }

  function callExtension(method, params = {}, { id = randomUUID(), timeoutMs = rpcTimeoutMs } = {}) {
    if (!extConn || extConn.closed) {
      const err = new Error("浏览器扩展未连接。请确认 Chrome / Edge 已打开，并在 Webbin 扩展设置页开启「桌面 MCP 桥接」。");
      err.code = "EXTENSION_OFFLINE";
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        if (extConn && !extConn.closed) {
          extConn.send({ type: "cancel", id, reason: "bridge timeout" });
        }
        reject(new Error(`扩展执行 ${method} 超时`));
      }, timeoutMs);
      pendingRpc.set(id, { resolve, reject, timer });
      const ok = extConn.send({ type: "request", id, method, params });
      if (!ok) {
        clearTimeout(timer);
        pendingRpc.delete(id);
        reject(new Error("发送请求到浏览器扩展失败"));
      }
    });
  }

  async function dispatch(method, params = {}, opts = {}) {
    touchActivity();
    cfg = loadConfig(configDir) || cfg;
    if ((!extConn || extConn.closed) && waitForExtensionMs > 0 && Date.now() - startedAt < waitForExtensionMs + 3000) {
      const remain = Math.max(0, Math.min(waitForExtensionMs, waitForExtensionMs + 3000 - (Date.now() - startedAt)));
      if (remain > 0) await waitForExtensionConnect(remain);
    }
    if (method === "webbin_status") {
      return {
        bridge_version: VERSION,
        port: server.address()?.port || listenPort,
        extension_connected: Boolean(extConn && !extConn.closed),
        extension_version: extInfo.version || null,
        cloud_fallback_enabled: Boolean(cfg.cloudFallback?.enabled),
        cloud_fallback_endpoint: cfg.cloudFallback?.endpoint || null,
        idle_timeout_ms: idleTimeoutMs,
      };
    }

    const canFallback = ["list_groups", "search_saved", "read_saved"].includes(method);
    if (!extConn || extConn.closed) {
      if (canFallback && cfg.cloudFallback?.enabled) {
        if (method === "list_groups") return fallback.listGroups();
        if (method === "search_saved") return fallback.searchSaved(params);
        if (method === "read_saved") return fallback.readSaved(params);
      }
      throw new Error(
        canFallback
          ? "浏览器扩展未连接，且未开启关浏览器云端只读兜底。请打开浏览器并启用 Webbin 扩展的「桌面 MCP 桥接」。"
          : "浏览器扩展未连接。网页与 B 站实时抓取需要打开浏览器并启用 Webbin 扩展的「桌面 MCP 桥接」。"
      );
    }

    return callExtension(method, params, opts);
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    cfg = loadConfig(configDir) || cfg;
    const token = req.headers["x-bridge-token"];
    if (!safeEqual(token, cfg.pairToken)) {
      res.writeHead(401);
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200);
      res.end(JSON.stringify({
        ok: true,
        version: VERSION,
        protocolVersion: PROTOCOL_VERSION,
        extensionConnected: Boolean(extConn && !extConn.closed),
        extensionVersion: extInfo.version || "",
        cloudFallbackEnabled: Boolean(cfg.cloudFallback?.enabled),
      }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/shutdown") {
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
      setTimeout(() => {
        if (extConn && !extConn.closed) extConn.close(1001, "bridge upgrading");
        rejectAllPending("桥接服务正在重启升级");
        server.close(() => { if (process.argv.includes("--daemon")) process.exit(0); });
        server.closeAllConnections?.();
      }, 20);
      return;
    }
    if (req.method === "POST" && url.pathname === "/revoke") {
      try {
        const body = await readJsonBody(req);
        if (body.clearCloud !== false) cfg = clearCloudFallback(configDir);
        if (body.rotate === true) cfg = rotatePairToken(configDir);
        if (extConn && !extConn.closed) {
          extConn.send({ type: "auth_error", error: "配对码已在命令行重置或撤销，请重新配对。" });
          extConn.close(4003, "revoked by CLI");
        }
        rejectAllPending("MCP 授权已在命令行撤销");
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, pairToken: body.rotate === true ? cfg.pairToken : undefined, cloudFallbackEnabled: Boolean(cfg.cloudFallback?.enabled) }));
      } catch (err) {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/cancel") {
      try {
        const body = await readJsonBody(req);
        const cancelled = cancelExtensionCall(String(body?.id || ""), String(body?.reason || "请求已取消"));
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, cancelled }));
      } catch (err) {
        res.writeHead(400);
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/clear-cloud") {
      cfg = clearCloudFallback(configDir);
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true, cloudFallbackEnabled: false }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/rpc") {
      let callId = "";
      let finished = false;
      const onClose = () => {
        if (!finished && callId) cancelExtensionCall(callId, "客户端连接已中断");
      };
      res.on("close", onClose);
      try {
        const body = await readJsonBody(req);
        if (!body || typeof body.method !== "string") {
          finished = true;
          res.writeHead(400);
          res.end(JSON.stringify({ error: "missing method" }));
          return;
        }
        callId = typeof body.id === "string" && body.id ? body.id : randomUUID();
        const result = await dispatch(body.method, body.params || {}, { id: callId });
        finished = true;
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end(JSON.stringify({ ok: true, result }));
        }
      } catch (err) {
        finished = true;
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
        }
      } finally {
        res.off("close", onClose);
      }
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: "not found" }));
  });

  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const conn = upgradeWebSocket(req, socket);
    if (!conn) return;

    let authed = false;
    let lastPong = Date.now();
    const authTimer = setTimeout(() => {
      if (!authed) conn.close(4001, "auth timeout");
    }, AUTH_TIMEOUT_MS);

    conn.onPong(() => { lastPong = Date.now(); });
    conn.onMessage((raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!authed) {
        cfg = loadConfig(configDir) || cfg;
        if (msg?.type !== "auth" || !safeEqual(msg.token, cfg.pairToken)) {
          clearTimeout(authTimer);
          conn.send({ type: "auth_error", error: "配对码无效，请核对本机配对码。" });
          conn.close(4003, "invalid token");
          return;
        }
        clearTimeout(authTimer);
        authed = true;
        if (msg.pendingRevoke === true) {
          cfg = clearCloudFallback(configDir);
          conn.send({ type: "revoked", ok: true });
          conn.close(1000, "pending revoke flushed");
          return;
        }
        if (extConn && extConn !== conn && !extConn.closed) {
          extConn.close(4000, "replaced by newer extension session");
        }
        extConn = conn;
        extInfo = { connected: true, version: String(msg.version || ""), connectedAt: Date.now() };
        touchActivity();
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
        } catch (err) {
          conn.send({ type: "cloud_fallback_ack", ok: false, error: String(err?.message || err) });
        }
        return;
      }

      if (msg?.type === "revoke") {
        cfg = clearCloudFallback(configDir);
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

  const closeBridge = (reason = "bridge shutting down") => new Promise((resolve) => {
    if (closed) { resolve(); return; }
    closed = true;
    if (idleTimer) { clearInterval(idleTimer); idleTimer = null; }
    resolveExtConnectWaiters(false);
    if (extConn && !extConn.closed) extConn.close(1000, reason);
    rejectAllPending("桥接服务已关闭");
    server.close(() => resolve());
    server.closeAllConnections?.();
  });

  if (idleTimeoutMs > 0) {
    const checkEvery = Math.min(15000, Math.max(50, Math.floor(idleTimeoutMs / 4)));
    idleTimer = setInterval(() => {
      if (closed || pendingRpc.size > 0) return;
      if (Date.now() - lastActivityAt >= idleTimeoutMs) {
        closeBridge("bridge idle timeout").then(() => onIdleExit?.());
      }
    }, checkEvery);
    idleTimer.unref?.();
  }

  return {
    port: server.address().port,
    server,
    getConfig: () => loadConfig(configDir) || cfg,
    dispatch,
    cancelExtensionCall,
    close: () => closeBridge("bridge shutting down"),
  };
}

export async function stopBridge(configDir) {
  const cfg = loadConfig(configDir);
  if (!cfg) return false;
  const existing = await probeBridge(cfg);
  if (!existing) return false;
  try {
    const resp = await fetch(`http://127.0.0.1:${cfg.port}/shutdown`, {
      method: "POST",
      headers: { "x-bridge-token": cfg.pairToken },
      signal: AbortSignal.timeout(1500),
    });
    if (!resp.ok) return false;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 80));
      if (!(await probeBridge(cfg))) return true;
    }
    return true;
  } catch {
    return false;
  }
}

export async function probeBridge(cfg) {
  try {
    const resp = await fetch(`http://127.0.0.1:${cfg.port}/health`, {
      headers: { "x-bridge-token": cfg.pairToken },
      signal: AbortSignal.timeout(1500),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

export async function ensureBridgeRunning(configDir) {
  const cfg = ensureConfig(configDir);
  const existing = await probeBridge(cfg);
  if (existing) {
    if ((existing.protocolVersion || 1) >= PROTOCOL_VERSION) return cfg;
    // 旧版桥接进程协议不兼容：尝试优雅关闭并拉起新版；老进程不支持 /shutdown 时明确报错阻断
    let stopped = false;
    try {
      const r = await fetch(`http://127.0.0.1:${cfg.port}/shutdown`, {
        method: "POST",
        headers: { "x-bridge-token": cfg.pairToken },
        signal: AbortSignal.timeout(1500),
      });
      if (r.ok) {
        for (let i = 0; i < 20; i++) {
          await new Promise((res) => setTimeout(res, 100));
          if (!(await probeBridge(cfg))) { stopped = true; break; }
        }
      }
    } catch {}
    if (!stopped) {
      throw new Error(
        `检测到旧版 Webbin 桥接进程 (v${existing.version || "未知"}) 仍在 127.0.0.1:${cfg.port} 运行，协议不兼容（缺少请求取消等保护）。请结束旧的 node 桥接进程后重试。`
      );
    }
  }
  const selfPath = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [selfPath, "--daemon"], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      ...(configDir ? { WEBBIN_MCP_HOME: configDir } : {}),
      WEBBIN_MCP_PORT: String(cfg.port),
    },
  });
  child.unref();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const h = await probeBridge(cfg);
    if (h && (h.protocolVersion || 1) >= PROTOCOL_VERSION) return cfg;
  }
  throw new Error(`无法在 127.0.0.1:${cfg.port} 启动 Webbin 桥接服务。`);
}

export async function callBridge(method, params = {}, { configDir, id = randomUUID(), signal } = {}) {
  const cfg = await ensureBridgeRunning(configDir);
  const timeoutSignal = AbortSignal.timeout(RPC_TIMEOUT_MS + 5000);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const resp = await fetch(`http://127.0.0.1:${cfg.port}/rpc`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-bridge-token": cfg.pairToken,
    },
    body: JSON.stringify({ id, method, params }),
    signal: combined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `桥接调用失败 (HTTP ${resp.status})`);
  }
  return data.result;
}

export async function cancelBridgeCall(id, reason = "AI 请求已取消", configDir) {
  const cfg = loadConfig(configDir);
  if (!cfg) return false;
  try {
    const resp = await fetch(`http://127.0.0.1:${cfg.port}/cancel`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bridge-token": cfg.pairToken,
      },
      body: JSON.stringify({ id, reason }),
      signal: AbortSignal.timeout(2000),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

if (process.argv.includes("--daemon")) {
  const rawIdle = process.env.WEBBIN_MCP_IDLE_MS;
  const idleTimeoutMs = rawIdle !== undefined && Number.isFinite(Number(rawIdle))
    ? Math.max(0, Number(rawIdle))
    : DEFAULT_IDLE_MS;
  startBridgeServer({
    idleTimeoutMs,
    waitForExtensionMs: DEFAULT_WAKE_WAIT_MS,
    onIdleExit: () => process.exit(0),
  }).catch((err) => {
    console.error("[webbin-bridge]", err);
    process.exit(1);
  });
}

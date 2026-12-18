import { randomUUID } from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { clearCloudFallback, ensureConfig, loadConfig, saveCloudFallback } from "./config.mjs";
import { createCloudFallback } from "./cloud-fallback.mjs";
import { safeEqual, upgradeWebSocket } from "./ws.mjs";

const VERSION = "0.11.0";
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

export async function startBridgeServer({ configDir, port: portOverride, fetchImpl } = {}) {
  let cfg = ensureConfig(configDir);
  const listenPort = portOverride !== undefined ? portOverride : cfg.port;
  const fallback = createCloudFallback(() => loadConfig(configDir) || cfg, fetchImpl);

  let extConn = null;
  let extInfo = { connected: false, version: "", connectedAt: 0 };
  const pendingRpc = new Map();

  function rejectAllPending(reason) {
    for (const [id, entry] of pendingRpc.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pendingRpc.delete(id);
    }
  }

  function callExtension(method, params = {}, timeoutMs = RPC_TIMEOUT_MS) {
    if (!extConn || extConn.closed) {
      const err = new Error("浏览器扩展未连接。请确认 Chrome / Edge 已打开，并在 Webbin 扩展设置页开启「桌面 MCP 桥接」。");
      err.code = "EXTENSION_OFFLINE";
      return Promise.reject(err);
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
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

  async function dispatch(method, params = {}) {
    cfg = loadConfig(configDir) || cfg;
    if (method === "webbin_status") {
      return {
        bridge_version: VERSION,
        port: server.address()?.port || listenPort,
        extension_connected: Boolean(extConn && !extConn.closed),
        extension_version: extInfo.version || null,
        cloud_fallback_enabled: Boolean(cfg.cloudFallback?.enabled),
        cloud_fallback_endpoint: cfg.cloudFallback?.endpoint || null,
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

    return callExtension(method, params);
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
        extensionConnected: Boolean(extConn && !extConn.closed),
        extensionVersion: extInfo.version || "",
        cloudFallbackEnabled: Boolean(cfg.cloudFallback?.enabled),
      }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/rpc") {
      try {
        const body = await readJsonBody(req);
        if (!body || typeof body.method !== "string") {
          res.writeHead(400);
          res.end(JSON.stringify({ error: "missing method" }));
          return;
        }
        const result = await dispatch(body.method, body.params || {});
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(200);
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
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
        if (extConn && extConn !== conn && !extConn.closed) {
          extConn.close(4000, "replaced by newer extension session");
        }
        extConn = conn;
        extInfo = { connected: true, version: String(msg.version || ""), connectedAt: Date.now() };
        conn.send({ type: "auth_ok", version: VERSION, cloudFallbackEnabled: Boolean(cfg.cloudFallback?.enabled) });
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

  return {
    port: server.address().port,
    server,
    getConfig: () => loadConfig(configDir) || cfg,
    dispatch,
    close: () => new Promise((resolve) => {
      if (extConn && !extConn.closed) extConn.close(1001, "bridge shutting down");
      rejectAllPending("桥接服务已关闭");
      server.close(() => resolve());
    }),
  };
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
  if (await probeBridge(cfg)) return cfg;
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
    if (await probeBridge(cfg)) return cfg;
  }
  throw new Error(`无法在 127.0.0.1:${cfg.port} 启动 Webbin 桥接服务。`);
}

export async function callBridge(method, params = {}, configDir) {
  const cfg = await ensureBridgeRunning(configDir);
  const resp = await fetch(`http://127.0.0.1:${cfg.port}/rpc`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-bridge-token": cfg.pairToken,
    },
    body: JSON.stringify({ method, params }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS + 5000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `桥接调用失败 (HTTP ${resp.status})`);
  }
  return data.result;
}

if (process.argv.includes("--daemon")) {
  startBridgeServer().catch((err) => {
    console.error("[webbin-bridge]", err);
    process.exit(1);
  });
}

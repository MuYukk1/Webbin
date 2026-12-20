// 统一管理 Webbin 浏览器扩展的 MCP 授权生命周期：
// 一次性 8 位配对码兑换长期 deviceToken、WebSocket 鉴权与重连、
// Cloudflare 云端兜底凭据同步（含 CF 账号切换/退出联动）、以及在线/离线撤销确认。

export function createMcpAuth({
  version,
  readCloudCreds,
  onPersistConfig,
  onRequest,
  onCancel,
  onAbortTasks,
} = {}) {
  let authEpoch = 0;
  let fallbackSeq = 0;
  let config = {
    enabled: false,
    port: 21891,
    deviceToken: "",
    cloudFallback: false,
    cloudSyncedToBridge: false,
    pendingRevoke: null, // { port, deviceToken } — 仅当离线撤销且本机桥接上仍有未确认清除的云端凭据时存在
  };
  let ws = null;
  let wsAuthed = false;
  let state = "disabled"; // disabled | connecting | connected | auth_error | disconnected | pending_revoke
  let lastError = "";
  let reconnectTimer = null;
  let reconnectDelay = 2000;
  let heartbeatTimer = null;
  let cloudAckWaiters = [];
  let revokeWaiters = [];

  function getEpoch() {
    return authEpoch;
  }

  function isAuthorized(epoch) {
    return config.enabled && Boolean(config.deviceToken) && !config.pendingRevoke && authEpoch === epoch;
  }

  function clearTimers() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  }

  function resolveRevokeWaiters(ok) {
    const list = revokeWaiters;
    revokeWaiters = [];
    for (const fn of list) { try { fn(ok); } catch {} }
  }

  function resolveCloudAckWaiters(msg) {
    const remaining = [];
    for (const fn of cloudAckWaiters) {
      let consumed = false;
      try { consumed = fn(msg) === true; } catch { consumed = true; }
      if (!consumed) remaining.push(fn);
    }
    cloudAckWaiters = remaining;
  }

  function waitCloudAck(expectedEnabled, timeoutMs = 1800) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      cloudAckWaiters.push((msg) => {
        if (msg && msg.ok === true && (expectedEnabled === undefined || msg.enabled === expectedEnabled)) {
          finish(true);
          return true;
        }
        if (msg === null) { finish(false); return true; }
        return false;
      });
    });
  }

  function disconnectSocket() {
    clearTimers();
    wsAuthed = false;
    if (ws) {
      const current = ws;
      ws = null;
      try { current.close(1000, "closed"); } catch {}
    }
    resolveRevokeWaiters(false);
    resolveCloudAckWaiters(null);
  }

  function startHeartbeat(socket) {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (ws === socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "ping" }));
      }
    }, 20000);
  }

  function scheduleReconnect() {
    const hasPending = Boolean(config.pendingRevoke?.deviceToken);
    if (!hasPending && (!config.enabled || !config.deviceToken || state === "auth_error")) return;
    if (reconnectTimer) return;
    const wait = reconnectDelay;
    reconnectDelay = Math.min(4000, reconnectDelay * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, wait);
  }

  async function setCloudSynced(val) {
    if (config.cloudSyncedToBridge === val) return;
    config = { ...config, cloudSyncedToBridge: val };
    await onPersistConfig?.(config);
  }

  async function syncCloudFallback(socket = ws, seq = ++fallbackSeq) {
    if (!socket || socket !== ws || !wsAuthed || socket.readyState !== WebSocket.OPEN) return false;
    if (!config.enabled || !config.cloudFallback) {
      const ack = waitCloudAck(false);
      socket.send(JSON.stringify({ type: "cloud_fallback", enabled: false }));
      const ok = await ack;
      if (ok && seq === fallbackSeq) await setCloudSynced(false);
      return ok;
    }
    try {
      const creds = await readCloudCreds?.();
      if (seq !== fallbackSeq || socket !== ws || !wsAuthed || socket.readyState !== WebSocket.OPEN || !config.enabled || !config.cloudFallback) {
        return false;
      }
      if (creds?.endpoint && creds?.token) {
        const ack = waitCloudAck(true);
        socket.send(JSON.stringify({ type: "cloud_fallback", enabled: true, endpoint: creds.endpoint, token: creds.token }));
        const ok = await ack;
        if (ok && seq === fallbackSeq) await setCloudSynced(true);
        return ok;
      }
      const ack = waitCloudAck(false);
      socket.send(JSON.stringify({ type: "cloud_fallback", enabled: false }));
      const ok = await ack;
      if (ok && seq === fallbackSeq) await setCloudSynced(false);
      return ok;
    } catch {
      if (seq === fallbackSeq && socket === ws && wsAuthed && socket.readyState === WebSocket.OPEN) {
        const ack = waitCloudAck(false);
        socket.send(JSON.stringify({ type: "cloud_fallback", enabled: false }));
        const ok = await ack;
        if (ok && seq === fallbackSeq) await setCloudSynced(false);
      }
      return false;
    }
  }

  function flushPendingRevoke(pending) {
    clearTimers();
    state = "pending_revoke";
    lastError = "扩展端已停用并终止任务，但本机 MCP 未运行，尚未确认清除云端兜底凭据。下次启动 MCP 会自动清除，或运行 npx -y webbin-mcp --revoke 立即清除。";
    const port = Number(pending.port) || 21891;
    let sock;
    try {
      sock = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    } catch {
      scheduleReconnect();
      return;
    }
    let finished = false;
    const finish = (cleared) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { sock.close(1000, "pending revoke done"); } catch {}
      if (!config.pendingRevoke) return;
      if (cleared) {
        config = { ...config, enabled: false, deviceToken: "", cloudFallback: false, cloudSyncedToBridge: false, pendingRevoke: null };
        state = "disabled";
        lastError = "";
        onPersistConfig?.(config);
      } else {
        scheduleReconnect();
      }
    };
    const timer = setTimeout(() => finish(false), 2000);
    sock.addEventListener("open", () => {
      sock.send(JSON.stringify({ type: "auth", token: pending.deviceToken, version }));
    });
    sock.addEventListener("message", (event) => {
      let msg;
      try { msg = JSON.parse(String(event.data || "")); } catch { return; }
      if (msg.type === "auth_ok") {
        sock.send(JSON.stringify({ type: "revoke" }));
      } else if (msg.type === "revoked" && msg.ok) {
        finish(true);
      } else if (msg.type === "auth_error") {
        // v0.12.0 已移除 --rotate：auth_error 意味着本机授权与云端凭据已被彻底撤销或替换为新配对
        finish(true);
      }
    });
    sock.addEventListener("error", () => finish(false));
    sock.addEventListener("close", () => finish(false));
  }

  function attachAuthedHandlers(socket) {
    socket.addEventListener("message", async (event) => {
      if (ws !== socket) return;
      let msg;
      try { msg = JSON.parse(String(event.data || "")); } catch { return; }

      if (msg.type === "auth_ok") {
        wsAuthed = true;
        state = "connected";
        lastError = "";
        reconnectDelay = 2000;
        syncCloudFallback(socket);
        startHeartbeat(socket);
        return;
      }

      if (msg.type === "auth_error") {
        wsAuthed = false;
        authEpoch++;
        onAbortTasks?.({ clearJobs: true });
        state = "auth_error";
        lastError = msg.error || "设备授权已失效，请重新配对。";
        config = { ...config, enabled: false, deviceToken: "", cloudFallback: false, cloudSyncedToBridge: false, pendingRevoke: null };
        disconnectSocket();
        onPersistConfig?.(config);
        return;
      }

      if (msg.type === "revoked") {
        resolveRevokeWaiters(Boolean(msg.ok));
        return;
      }

      if (msg.type === "cloud_fallback_ack") {
        resolveCloudAckWaiters(msg);
        return;
      }

      if (msg.type === "ping") {
        socket.send(JSON.stringify({ type: "pong" }));
        return;
      }

      if (msg.type === "cancel" && typeof msg.id === "string") {
        onCancel?.(msg.id);
        return;
      }

      if (msg.type === "request" && typeof msg.id === "string") {
        if (!config.enabled || !config.deviceToken || config.pendingRevoke) {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "response", id: msg.id, error: "MCP 授权已关闭" }));
          }
          return;
        }
        onRequest?.(socket, msg, authEpoch);
      }
    });

    socket.addEventListener("close", () => {
      if (ws !== socket) return;
      ws = null;
      wsAuthed = false;
      clearTimers();
      resolveRevokeWaiters(false);
      resolveCloudAckWaiters(null);
      if (state !== "auth_error" && config.enabled && config.deviceToken) {
        state = "disconnected";
        if (!lastError) lastError = "等待 AI 客户端启动 Webbin MCP…";
        scheduleReconnect();
      }
    });

    socket.addEventListener("error", () => {
      if (ws !== socket) return;
      if (state !== "auth_error") lastError = "本机 MCP 未运行，启动 AI 客户端后会自动连接。";
    });
  }

  function connect() {
    clearTimers();
    if (config.pendingRevoke?.deviceToken) {
      disconnectSocket();
      flushPendingRevoke(config.pendingRevoke);
      return;
    }
    if (!config.enabled || !config.deviceToken) {
      disconnectSocket();
      state = "disabled";
      lastError = "";
      return;
    }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

    state = "connecting";
    lastError = "";
    const port = Number(config.port) || 21891;
    let socket;
    try {
      socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    } catch (err) {
      state = "disconnected";
      lastError = String(err?.message || err);
      scheduleReconnect();
      return;
    }
    ws = socket;
    wsAuthed = false;
    attachAuthedHandlers(socket);

    socket.addEventListener("open", () => {
      if (ws !== socket) return;
      socket.send(JSON.stringify({ type: "auth", token: config.deviceToken, version }));
    });
  }

  // 使用一次性 8 位数字配对码建立长期设备授权（并清空任何旧会话批量任务缓存）
  async function pairWithCode({ port = 21891, code, cloudFallback = false } = {}) {
    const digits = String(code || "").replace(/[\s-]+/g, "");
    if (!/^\d{8}$/.test(digits)) {
      throw new Error("请输入 8 位数字一次性配对码（可带空格）。");
    }
    const targetPort = Number(port) || 21891;
    if (!Number.isInteger(targetPort) || targetPort < 1024 || targetPort > 65535) {
      throw new Error("端口需在 1024–65535 之间。");
    }

    const result = await new Promise((resolve, reject) => {
      let settled = false;
      let sock;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          try { sock?.close(1000, "pair failed"); } catch {}
          reject(err);
        } else {
          resolve(val);
        }
      };
      const timer = setTimeout(() => finish(new Error("连接本机 MCP 超时，请先运行 npx -y webbin-mcp --pair 生成配对码。")), 4500);
      try {
        sock = new WebSocket(`ws://127.0.0.1:${targetPort}/ws`);
      } catch (err) {
        finish(new Error(String(err?.message || err)));
        return;
      }
      sock.addEventListener("open", () => {
        sock.send(JSON.stringify({ type: "pair", code: digits, version }));
      });
      sock.addEventListener("message", (event) => {
        let msg;
        try { msg = JSON.parse(String(event.data || "")); } catch { return; }
        if (msg.type === "pair_ok" && typeof msg.deviceToken === "string" && msg.deviceToken.length >= 32) {
          finish(null, { socket: sock, deviceToken: msg.deviceToken });
        } else if (msg.type === "pair_error") {
          finish(new Error(msg.error || "一次性配对码无效或已过期。"));
        }
      });
      sock.addEventListener("error", () => finish(new Error(`无法连接 127.0.0.1:${targetPort}，请先运行 npx -y webbin-mcp --pair。`)));
      sock.addEventListener("close", () => finish(new Error("配对连接已关闭，请确认配对码未过期后重试。")));
    });

    authEpoch++;
    onAbortTasks?.({ clearJobs: true });
    disconnectSocket();

    config = {
      enabled: true,
      port: targetPort,
      deviceToken: result.deviceToken,
      cloudFallback: Boolean(cloudFallback),
      cloudSyncedToBridge: false,
      pendingRevoke: null,
    };
    ws = result.socket;
    wsAuthed = true;
    state = "connected";
    lastError = "";
    reconnectDelay = 2000;
    attachAuthedHandlers(result.socket);
    startHeartbeat(result.socket);
    await onPersistConfig?.(config);
    if (config.cloudFallback) {
      await syncCloudFallback(result.socket);
    }
    return { ok: true, status: getStatus() };
  }

  async function applyConfig(next) {
    const prev = config;
    const seq = ++fallbackSeq;
    const normalized = {
      enabled: next?.enabled === true,
      port: Number(next?.port) || 21891,
      deviceToken: String(next?.deviceToken || ""),
      cloudFallback: next?.cloudFallback === true,
      cloudSyncedToBridge: next?.cloudSyncedToBridge !== undefined ? next.cloudSyncedToBridge === true : prev.cloudSyncedToBridge,
      pendingRevoke: next?.pendingRevoke && typeof next.pendingRevoke === "object" ? next.pendingRevoke : null,
    };

    const wasActive = prev.enabled && Boolean(prev.deviceToken) && !prev.pendingRevoke;
    const isActive = normalized.enabled && Boolean(normalized.deviceToken) && !normalized.pendingRevoke;
    if (wasActive && !isActive) {
      authEpoch++;
      onAbortTasks?.({ clearJobs: false });
    }

    const changedConn = isActive !== wasActive
      || normalized.port !== prev.port
      || normalized.deviceToken !== prev.deviceToken
      || Boolean(normalized.pendingRevoke) !== Boolean(prev.pendingRevoke);

    config = normalized;
    reconnectDelay = 2000;

    let cloudSynced = true;
    if (config.pendingRevoke?.deviceToken) {
      disconnectSocket();
      flushPendingRevoke(config.pendingRevoke);
      return { ok: true, confirmed: false, status: getStatus() };
    }
    if (!isActive) {
      if (ws && wsAuthed && ws.readyState === WebSocket.OPEN && (prev.cloudFallback || config.cloudSyncedToBridge)) {
        const ack = waitCloudAck(false);
        ws.send(JSON.stringify({ type: "cloud_fallback", enabled: false }));
        cloudSynced = await ack;
        if (cloudSynced) await setCloudSynced(false);
      } else if (wasActive && (prev.cloudFallback || config.cloudSyncedToBridge)) {
        cloudSynced = false;
      }
      disconnectSocket();
      state = "disabled";
      lastError = "";
    } else if (changedConn || !ws || ws.readyState !== WebSocket.OPEN) {
      disconnectSocket();
      connect();
    } else if (config.cloudFallback !== prev.cloudFallback) {
      cloudSynced = await syncCloudFallback(ws, seq);
    }

    return { ok: true, confirmed: cloudSynced, status: getStatus() };
  }

  async function revoke() {
    const prevToken = config.deviceToken || config.pendingRevoke?.deviceToken || "";
    const prevPort = config.pendingRevoke?.port || config.port || 21891;
    const hadCloudOnBridge = Boolean(config.cloudFallback || config.cloudSyncedToBridge || config.pendingRevoke);
    fallbackSeq++;
    authEpoch++;
    onAbortTasks?.({ clearJobs: true });

    let confirmed = true;
    if (ws && wsAuthed && ws.readyState === WebSocket.OPEN) {
      confirmed = await new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), 1800);
        revokeWaiters.push((ok) => { clearTimeout(timer); resolve(ok); });
        ws.send(JSON.stringify({ type: "revoke" }));
      });
    } else if (hadCloudOnBridge && prevToken) {
      confirmed = false;
    }

    disconnectSocket();

    if (!confirmed && hadCloudOnBridge && prevToken) {
      const pending = { port: prevPort, deviceToken: prevToken, at: Date.now() };
      config = {
        enabled: false,
        port: prevPort,
        deviceToken: "",
        cloudFallback: false,
        cloudSyncedToBridge: true,
        pendingRevoke: pending,
      };
      await onPersistConfig?.(config);
      flushPendingRevoke(pending);
      return { ok: true, confirmed: false, status: getStatus() };
    }

    config = {
      enabled: false,
      port: prevPort,
      deviceToken: "",
      cloudFallback: false,
      cloudSyncedToBridge: false,
      pendingRevoke: null,
    };
    state = "disabled";
    lastError = "";
    await onPersistConfig?.(config);
    return { ok: true, confirmed: true, status: getStatus() };
  }

  function getStatus() {
    return {
      enabled: config.enabled,
      port: config.port,
      paired: Boolean(config.deviceToken),
      cloudFallback: config.cloudFallback,
      pendingRevoke: Boolean(config.pendingRevoke?.deviceToken),
      state,
      error: lastError,
    };
  }

  return {
    getEpoch,
    isAuthorized,
    pairWithCode,
    applyConfig,
    syncCloudFallback: () => syncCloudFallback(ws),
    revoke,
    getStatus,
  };
}

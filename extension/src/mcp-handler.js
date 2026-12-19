import { Readability } from "@mozilla/readability";
import { createBiliClient } from "./bili-client.js";

const MAX_BATCH_JOBS = 10;

function sliceText(text, cursor = 0, maxChars = 12000) {
  const full = String(text || "");
  const start = Math.max(0, Number(cursor) || 0);
  const size = Math.min(20000, Math.max(200, Number(maxChars) || 12000));
  const chunk = full.slice(start, start + size);
  const next = start + chunk.length;
  return {
    content_chunk: chunk,
    cursor: start,
    next_cursor: next < full.length ? next : null,
    total_chars: full.length,
    has_more: next < full.length,
  };
}

function parseArticleHtml(html, finalUrl) {
  const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
  const base = doc.createElement("base");
  base.href = finalUrl;
  doc.head?.prepend(base);
  const titleFallback = (doc.title || "").trim() || finalUrl;
  const parsed = new Readability(doc).parse();
  const text = (parsed?.textContent || doc.body?.innerText || doc.body?.textContent || "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!text) throw new Error("未能提取到有效正文内容（可能需要页面脚本渲染或登录）");
  const title = (parsed?.title || titleFallback).trim().slice(0, 500);
  const site = new URL(finalUrl).hostname;
  return { url: finalUrl, title, site, content: text };
}

// Note: runs inside MV3 Offscreen Document where ONLY chrome.runtime is available (NO chrome.storage!).
// All persistence is owned by background.js and passed in via applyConfig / onRevokeConfirmed.
export function createMcpBridgeClient({ serviceCall, version, onRevokeConfirmed, onCloudCleared } = {}) {
  const bili = createBiliClient({
    webFetch: (url, signal) => serviceCall({ type: "web", url }, { signal }),
  });

  const jobs = new Map();
  const activeCalls = new Map();
  let authEpoch = 0;
  let fallbackSeq = 0;
  let config = { enabled: false, port: 21891, pairToken: "", cloudFallback: false, pendingClearCloud: false, pendingRevoke: null };
  let ws = null;
  let wsAuthed = false;
  let state = "disabled"; // disabled | connecting | connected | auth_error | disconnected | pending_revoke
  let lastError = "";
  let reconnectTimer = null;
  let reconnectDelay = 2000;
  let heartbeatTimer = null;
  let revokeWaiters = [];
  let cloudAckWaiters = [];

  function assertAuthorized(epoch, signal) {
    if (signal?.aborted) throw new Error("请求已取消");
    if (!config.enabled || authEpoch !== epoch) {
      throw new Error("MCP 授权已撤销，操作已终止");
    }
  }

  function abortAllActiveTasks() {
    authEpoch++;
    for (const [id, ctrl] of activeCalls.entries()) {
      try { ctrl.abort(); } catch {}
      activeCalls.delete(id);
    }
    for (const job of jobs.values()) {
      if (job.status === "running") {
        try { job.controller.abort(); } catch {}
        job.status = "cancelled";
        job.finishedAt = Date.now();
      }
    }
  }

  function pruneOldJobs() {
    if (jobs.size <= MAX_BATCH_JOBS) return;
    const finished = [...jobs.values()]
      .filter((j) => j.status !== "running")
      .sort((a, b) => a.createdAt - b.createdAt);
    while (jobs.size > MAX_BATCH_JOBS && finished.length) {
      jobs.delete(finished.shift().id);
    }
  }

  async function saveToLibrary({ url, title, content = "", kind, type = "web", group_id = "default" }, { epoch, signal } = {}) {
    if (epoch !== undefined) assertAuthorized(epoch, signal);
    const saved = await serviceCall({
      type: "api",
      method: "POST",
      path: "/api/save",
      body: {
        url,
        title,
        content,
        ...(kind ? { kind } : {}),
        type: type === "bilibili" ? "bilibili" : "web",
        group_id: group_id || "default",
      },
    }, { signal });
    return { id: saved.id, title: saved.title, group_id: saved.group_id, origin: saved.origin };
  }

  async function runTool(method, params = {}, { signal, epoch = authEpoch } = {}) {
    assertAuthorized(epoch, signal);

    if (method === "list_groups") {
      const { groups = [] } = await serviceCall({ type: "api", method: "GET", path: "/api/groups" }, { signal });
      return { groups, source: "extension" };
    }

    if (method === "search_saved") {
      const { items = [] } = await serviceCall({ type: "api", method: "GET", path: "/api/items" }, { signal });
      const q = String(params.query || "").trim().toLowerCase();
      const gid = params.group_id || "all";
      const kind = params.kind || "all";
      const filtered = items.filter((it) => {
        if (gid && gid !== "all" && (it.group_id || "default") !== gid) return false;
        if (kind && kind !== "all") {
          const k = it.kind || (it.type === "web" ? "web" : (/评论/.test(it.title || "") ? "comments" : (/字幕/.test(it.title || "") ? "subtitle" : "other")));
          if (k !== kind) return false;
        }
        if (q) {
          const hay = `${it.title || ""}\n${it.site || ""}\n${it.url || ""}\n${it.summary || ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      const limit = Math.min(100, Math.max(1, Number(params.limit) || 20));
      const offset = Math.max(0, Number(params.offset) || 0);
      const page = filtered.slice(offset, offset + limit).map((it) => ({
        id: it.id,
        title: it.title,
        url: it.url,
        site: it.site,
        type: it.type,
        kind: it.kind || "",
        group_id: it.group_id || "default",
        origin: it.origin || "local",
        created_at: it.created_at,
        has_content: Boolean(it.has_content ?? it.content),
        summary: String(it.summary || "").slice(0, 320),
      }));
      return {
        total: filtered.length,
        offset,
        items: page,
        has_more: offset + page.length < filtered.length,
        source: "extension",
      };
    }

    if (method === "read_saved") {
      const id = String(params.id || "");
      if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("请提供有效的 32 位条目 ID。");
      const item = await serviceCall({ type: "api", method: "GET", path: "/api/item/" + id }, { signal });
      return {
        id: item.id,
        title: item.title,
        url: item.url,
        site: item.site,
        type: item.type,
        kind: item.kind || "",
        group_id: item.group_id || "default",
        created_at: item.created_at,
        summary: item.summary || "",
        ...sliceText(item.content || "", params.cursor, params.max_chars || 8000),
        source: "extension",
      };
    }

    if (method === "save_item") {
      return { saved: await saveToLibrary(params, { epoch, signal }) };
    }

    if (method === "extract_article") {
      const targetUrl = String(params.url || "").trim();
      const r = await serviceCall({ type: "web", url: targetUrl }, { signal });
      assertAuthorized(epoch, signal);
      if (r.status >= 400) throw new Error(`网页返回 HTTP ${r.status}`);
      const article = parseArticleHtml(r.responseText, r.finalUrl || targetUrl);
      let saved = null;
      if (params.save === true) {
        saved = await saveToLibrary({
          url: article.url,
          title: article.title,
          content: article.content,
          kind: "web",
          type: "web",
          group_id: params.group_id,
        }, { epoch, signal });
      }
      return {
        url: article.url,
        title: article.title,
        site: article.site,
        saved,
        ...sliceText(article.content, params.cursor, params.max_chars || 12000),
      };
    }

    if (method === "get_video_info") {
      return bili.getVideoInfo(params.video, params.page || 1, signal);
    }

    if (method === "get_subtitle") {
      const res = await bili.getSubtitle(params.video, params.page || 1, signal);
      assertAuthorized(epoch, signal);
      let saved = null;
      if (params.save === true) {
        saved = await saveToLibrary({
          url: res.url,
          title: `${res.baseTitle} · ${res.suffix}`,
          content: res.content,
          kind: "subtitle",
          type: "bilibili",
          group_id: params.group_id,
        }, { epoch, signal });
      }
      return {
        url: res.url,
        title: `${res.baseTitle} · ${res.suffix}`,
        stat: res.stat,
        saved,
        ...sliceText(res.content, params.cursor, params.max_chars || 12000),
      };
    }

    if (method === "get_comments") {
      const res = await bili.getComments(params.video, {
        maxMain: params.max_main ?? 30,
        includeReplies: params.include_replies !== false,
        maxRepliesPerComment: params.max_replies_per_comment ?? 5,
      }, signal);
      assertAuthorized(epoch, signal);
      let saved = null;
      if (params.save === true) {
        saved = await saveToLibrary({
          url: res.url,
          title: `${res.baseTitle} · ${res.suffix}`,
          content: res.content,
          kind: "comments",
          type: "bilibili",
          group_id: params.group_id,
        }, { epoch, signal });
      }
      return {
        url: res.url,
        title: `${res.baseTitle} · ${res.suffix}`,
        stat: res.stat,
        saved,
        ...sliceText(res.content, params.cursor, params.max_chars || 12000),
      };
    }

    if (method === "list_up_videos") {
      return bili.listUpVideos(params.up, params, signal);
    }

    if (method === "start_batch") {
      const kind = params.kind;
      if (!["urls", "up_subtitles", "up_comments", "video_comments"].includes(kind)) {
        throw new Error("不支持的批量类型：" + kind);
      }
      let targets = [];
      if (kind === "urls" || kind === "video_comments") {
        const raw = Array.isArray(params.urls) ? params.urls : [];
        targets = [...new Set(raw.map((x) => String(x || "").trim()).filter(Boolean))].slice(0, 100);
        if (!targets.length) throw new Error("请提供至少一个网址或视频 BV 号");
      } else {
        const upRes = await bili.listUpVideos(params.up, {
          preset: params.preset || "30d",
          start_date: params.start_date,
          end_date: params.end_date,
          max: Math.min(100, Math.max(1, Number(params.max_videos) || 20)),
        }, signal);
        targets = upRes.videos.map((v) => v.url);
        if (!targets.length) throw new Error("该时间范围内未找到 UP 主投稿视频");
      }
      assertAuthorized(epoch, signal);

      pruneOldJobs();
      const job = {
        id: crypto.randomUUID(),
        kind,
        epoch,
        status: "running",
        total: targets.length,
        done: 0,
        succeeded: 0,
        failed: 0,
        results: [],
        errors: [],
        createdAt: Date.now(),
        finishedAt: 0,
        controller: new AbortController(),
      };
      jobs.set(job.id, job);

      (async () => {
        const jobSignal = job.controller.signal;
        for (const target of targets) {
          if (jobSignal.aborted || !config.enabled || authEpoch !== job.epoch) {
            job.controller.abort();
            break;
          }
          try {
            let item;
            if (kind === "urls") {
              const r = await serviceCall({ type: "web", url: target }, { signal: jobSignal });
              assertAuthorized(job.epoch, jobSignal);
              if (r.status >= 400) throw new Error(`HTTP ${r.status}`);
              const article = parseArticleHtml(r.responseText, r.finalUrl || target);
              let saved = null;
              if (params.save === true) {
                saved = await saveToLibrary({
                  url: article.url, title: article.title, content: article.content,
                  kind: "web", type: "web", group_id: params.group_id,
                }, { epoch: job.epoch, signal: jobSignal });
              }
              item = { target, url: article.url, title: article.title, site: article.site, content: article.content, saved };
            } else if (kind === "up_subtitles") {
              const res = await bili.getSubtitle(target, 1, jobSignal);
              assertAuthorized(job.epoch, jobSignal);
              let saved = null;
              if (params.save === true) {
                saved = await saveToLibrary({
                  url: res.url, title: `${res.baseTitle} · ${res.suffix}`, content: res.content,
                  kind: "subtitle", type: "bilibili", group_id: params.group_id,
                }, { epoch: job.epoch, signal: jobSignal });
              }
              item = { target, url: res.url, title: `${res.baseTitle} · ${res.suffix}`, stat: res.stat, content: res.content, saved };
            } else {
              const res = await bili.getComments(target, {
                maxMain: params.max_main_comments ?? 30,
                includeReplies: params.include_replies === true,
                maxRepliesPerComment: params.include_replies === true ? 5 : 0,
              }, jobSignal);
              assertAuthorized(job.epoch, jobSignal);
              let saved = null;
              if (params.save === true) {
                saved = await saveToLibrary({
                  url: res.url, title: `${res.baseTitle} · ${res.suffix}`, content: res.content,
                  kind: "comments", type: "bilibili", group_id: params.group_id,
                }, { epoch: job.epoch, signal: jobSignal });
              }
              item = { target, url: res.url, title: `${res.baseTitle} · ${res.suffix}`, stat: res.stat, content: res.content, saved };
            }
            if (jobSignal.aborted || authEpoch !== job.epoch) break;
            job.results.push(item);
            job.succeeded++;
            job.done++;
          } catch (err) {
            if (jobSignal.aborted || authEpoch !== job.epoch) break;
            job.errors.push({ target, error: String(err?.message || err).slice(0, 200) });
            job.failed++;
            job.done++;
          }
          if (!jobSignal.aborted && authEpoch === job.epoch && job.done < job.total) {
            await new Promise((r) => {
              const t = setTimeout(r, kind === "urls" ? 200 : 500);
              jobSignal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true });
            });
          }
        }
        job.status = (jobSignal.aborted || authEpoch !== job.epoch) ? "cancelled" : "completed";
        job.finishedAt = Date.now();
      })();

      return { job_id: job.id, kind: job.kind, status: job.status, total: job.total };
    }

    if (method === "get_batch_status") {
      const job = jobs.get(String(params.job_id || ""));
      if (!job) throw new Error("未找到批量任务：" + params.job_id);
      return {
        job_id: job.id,
        kind: job.kind,
        status: job.status,
        total: job.total,
        done: job.done,
        succeeded: job.succeeded,
        failed: job.failed,
        errors: job.errors.slice(0, 20),
      };
    }

    if (method === "cancel_batch") {
      const job = jobs.get(String(params.job_id || ""));
      if (!job) throw new Error("未找到批量任务：" + params.job_id);
      job.controller.abort();
      if (job.status === "running") {
        job.status = "cancelled";
        job.finishedAt = Date.now();
      }
      return {
        job_id: job.id,
        status: job.status,
        done: job.done,
        succeeded: job.succeeded,
        failed: job.failed,
      };
    }

    if (method === "read_batch_results") {
      const job = jobs.get(String(params.job_id || ""));
      if (!job) throw new Error("未找到批量任务：" + params.job_id);
      const offset = Math.max(0, Number(params.offset) || 0);
      const limit = Math.min(20, Math.max(1, Number(params.limit) || 5));
      const maxChars = Math.min(12000, Math.max(200, Number(params.max_chars_per_item) || 3000));
      const page = job.results.slice(offset, offset + limit).map((r, i) => ({
        index: offset + i,
        target: r.target,
        url: r.url,
        title: r.title,
        stat: r.stat || "",
        saved: r.saved || null,
        content_preview: String(r.content || "").slice(0, maxChars),
        total_chars: String(r.content || "").length,
        truncated: String(r.content || "").length > maxChars,
      }));
      return {
        job_id: job.id,
        status: job.status,
        total_results: job.results.length,
        offset,
        items: page,
        has_more: offset + page.length < job.results.length,
      };
    }

    if (method === "read_batch_item") {
      const job = jobs.get(String(params.job_id || ""));
      if (!job) throw new Error("未找到批量任务：" + params.job_id);
      const index = Number(params.index);
      if (!Number.isInteger(index) || index < 0 || index >= job.results.length) {
        throw new Error(`批量结果索引越界：${params.index}（当前共 ${job.results.length} 条）`);
      }
      const r = job.results[index];
      return {
        job_id: job.id,
        index,
        target: r.target,
        url: r.url,
        title: r.title,
        stat: r.stat || "",
        saved: r.saved || null,
        ...sliceText(r.content || "", params.cursor, params.max_chars || 8000),
      };
    }

    throw new Error("未知 MCP 工具：" + method);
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

  function resolveCloudAckWaiters(msg) {
    const remaining = [];
    for (const fn of cloudAckWaiters) {
      let consumed = false;
      try { consumed = fn(msg) === true; } catch { consumed = true; }
      if (!consumed) remaining.push(fn);
    }
    cloudAckWaiters = remaining;
  }

  async function pushCloudFallbackToSocket(socket, seq = ++fallbackSeq) {
    if (!socket || socket !== ws || !wsAuthed || socket.readyState !== WebSocket.OPEN) return false;
    if (!config.cloudFallback) {
      const ackPromise = waitCloudAck(false);
      socket.send(JSON.stringify({ type: "cloud_fallback", enabled: false }));
      const ok = await ackPromise;
      if (ok && seq === fallbackSeq && !config.cloudFallback && config.pendingClearCloud) {
        config = { ...config, pendingClearCloud: false };
        onCloudCleared?.();
      }
      return ok;
    }
    try {
      const creds = await serviceCall({ type: "mcp-cloud-creds" }, { settingsPage: true });
      // 异步读取完成后重新核对版本与当前授权状态，防止迟到结果重新开启已关闭的云端兜底
      if (seq !== fallbackSeq || socket !== ws || !wsAuthed || socket.readyState !== WebSocket.OPEN || !config.enabled || !config.cloudFallback) {
        return false;
      }
      if (creds?.endpoint && creds?.token) {
        const ackPromise = waitCloudAck(true);
        socket.send(JSON.stringify({ type: "cloud_fallback", enabled: true, endpoint: creds.endpoint, token: creds.token }));
        return await ackPromise;
      }
      const ackPromise = waitCloudAck(false);
      socket.send(JSON.stringify({ type: "cloud_fallback", enabled: false }));
      return await ackPromise;
    } catch {
      if (seq === fallbackSeq && socket === ws && wsAuthed && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "cloud_fallback", enabled: false }));
      }
      return false;
    }
  }

  function clearTimers() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  }

  function resolveRevokeWaiters(ok) {
    const waiters = revokeWaiters;
    revokeWaiters = [];
    for (const fn of waiters) { try { fn(ok); } catch {} }
  }

  function disconnectSocket() {
    clearTimers();
    wsAuthed = false;
    if (ws) {
      const current = ws;
      ws = null;
      try { current.close(1000, "closed"); } catch {}
    }
  }

  function scheduleReconnect() {
    const hasPending = Boolean(config.pendingRevoke?.pairToken);
    if (!hasPending && (!config.enabled || !config.pairToken || state === "auth_error")) return;
    if (reconnectTimer) return;
    const wait = reconnectDelay;
    reconnectDelay = Math.min(15000, reconnectDelay * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, wait);
  }

  function sendRevokeOnTempSocket(port, pairToken, timeoutMs = 1800) {
    return new Promise((resolve) => {
      if (!pairToken) { resolve("offline"); return; }
      let done = false;
      const finish = (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { sock?.close(1000, "revoke done"); } catch {}
        resolve(res);
      };
      let sock;
      const timer = setTimeout(() => finish("offline"), timeoutMs);
      try {
        sock = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      } catch {
        finish("offline");
        return;
      }
      sock.addEventListener("open", () => {
        sock.send(JSON.stringify({ type: "auth", token: pairToken, version, pendingRevoke: true }));
      });
      sock.addEventListener("message", (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || ""));
          if (msg.type === "revoked" && msg.ok) finish("confirmed");
          else if (msg.type === "auth_error") finish("invalid_token");
        } catch {}
      });
      sock.addEventListener("error", () => finish("offline"));
      sock.addEventListener("close", () => finish("offline"));
    });
  }

  function connect() {
    clearTimers();
    const pendingRev = config.pendingRevoke;
    if (pendingRev?.pairToken) {
      state = "pending_revoke";
      lastError = "等待本机 MCP 服务启动以确认清除云端兜底凭据，或运行 --clear-cloud 立即清除。";
      sendRevokeOnTempSocket(pendingRev.port || config.port || 21891, pendingRev.pairToken).then((res) => {
        if (res === "confirmed" || res === "invalid_token") {
          config = { ...config, pendingRevoke: null, cloudFallback: false, enabled: false, pairToken: "" };
          state = "disabled";
          lastError = "";
          onRevokeConfirmed?.();
        } else if (config.pendingRevoke?.pairToken) {
          scheduleReconnect();
        }
      });
      return;
    }

    if (!config.enabled || !config.pairToken) {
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

    socket.addEventListener("open", () => {
      if (ws !== socket) return;
      socket.send(JSON.stringify({ type: "auth", token: config.pairToken, version }));
    });

    socket.addEventListener("message", async (event) => {
      if (ws !== socket) return;
      let msg;
      try { msg = JSON.parse(String(event.data || "")); } catch { return; }

      if (msg.type === "auth_ok") {
        wsAuthed = true;
        state = "connected";
        lastError = "";
        reconnectDelay = 2000;
        pushCloudFallbackToSocket(socket);
        heartbeatTimer = setInterval(() => {
          if (ws === socket && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "ping" }));
          }
        }, 20000);
        return;
      }

      if (msg.type === "auth_error") {
        wsAuthed = false;
        state = "auth_error";
        lastError = msg.error || "配对码校验失败";
        abortAllActiveTasks();
        disconnectSocket();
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
        const ctrl = activeCalls.get(msg.id);
        if (ctrl) {
          try { ctrl.abort(); } catch {}
          activeCalls.delete(msg.id);
        }
        return;
      }

      if (msg.type === "request" && typeof msg.id === "string") {
        if (!config.enabled) {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "response", id: msg.id, error: "MCP 授权已关闭" }));
          }
          return;
        }
        const ctrl = new AbortController();
        const epoch = authEpoch;
        activeCalls.set(msg.id, ctrl);
        try {
          const result = await runTool(msg.method, msg.params || {}, { signal: ctrl.signal, epoch });
          if (!ctrl.signal.aborted && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "response", id: msg.id, result }));
          }
        } catch (err) {
          if (!ctrl.signal.aborted && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "response", id: msg.id, error: String(err?.message || err).slice(0, 400) }));
          }
        } finally {
          activeCalls.delete(msg.id);
        }
      }
    });

    socket.addEventListener("close", () => {
      if (ws !== socket) return;
      ws = null;
      wsAuthed = false;
      clearTimers();
      resolveRevokeWaiters(false);
      resolveCloudAckWaiters(null);
      if (state !== "auth_error" && config.enabled) {
        state = "disconnected";
        if (!lastError) lastError = "等待本机 MCP 服务启动…";
        scheduleReconnect();
      }
    });

    socket.addEventListener("error", () => {
      if (ws !== socket) return;
      if (state !== "auth_error") lastError = "本机 MCP 服务未运行，启动 AI 客户端后会自动连接。";
    });
  }

  async function applyConfig(next) {
    const prev = config;
    const seq = ++fallbackSeq;
    const normalized = {
      enabled: next?.enabled === true,
      port: Number(next?.port) || 21891,
      pairToken: String(next?.pairToken || ""),
      cloudFallback: next?.enabled === true && next?.cloudFallback === true,
      pendingClearCloud: next?.pendingClearCloud === true && !(next?.enabled === true && next?.cloudFallback === true),
      pendingRevoke: next?.pendingRevoke || null,
    };

    const turningOff = prev.enabled && !normalized.enabled;
    const hadCloud = Boolean(prev.cloudFallback || prev.pendingClearCloud);
    const disablingFallbackOnly = normalized.enabled && !normalized.cloudFallback && hadCloud;
    if (turningOff) {
      abortAllActiveTasks();
    }

    let cloudClearConfirmed = true;
    if (turningOff && hadCloud) {
      if (ws && wsAuthed && ws.readyState === WebSocket.OPEN) {
        cloudClearConfirmed = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), 1800);
          revokeWaiters.push((ok) => { clearTimeout(timer); resolve(ok); });
          ws.send(JSON.stringify({ type: "revoke" }));
        });
      } else {
        const res = await sendRevokeOnTempSocket(prev.port || 21891, prev.pairToken);
        cloudClearConfirmed = res === "confirmed" || res === "invalid_token";
      }
      if (!cloudClearConfirmed && !normalized.pendingRevoke) {
        normalized.pendingRevoke = { port: prev.port || 21891, pairToken: prev.pairToken, at: Date.now() };
      }
      normalized.pendingClearCloud = false;
    } else if (disablingFallbackOnly) {
      if (ws && wsAuthed && ws.readyState === WebSocket.OPEN) {
        const ackPromise = waitCloudAck(false);
        ws.send(JSON.stringify({ type: "cloud_fallback", enabled: false }));
        cloudClearConfirmed = await ackPromise;
      } else {
        cloudClearConfirmed = false;
      }
      normalized.pendingClearCloud = !cloudClearConfirmed;
    }

    config = normalized;
    reconnectDelay = 2000;
    const changedConn = config.enabled !== prev.enabled || config.port !== prev.port || config.pairToken !== prev.pairToken;
    if (config.pendingRevoke?.pairToken) {
      disconnectSocket();
      connect();
    } else if (!config.enabled) {
      disconnectSocket();
      state = "disabled";
      lastError = "";
    } else if (changedConn || !ws || ws.readyState !== WebSocket.OPEN) {
      disconnectSocket();
      connect();
    } else if (config.cloudFallback) {
      await pushCloudFallbackToSocket(ws, seq);
    }
    return {
      confirmed: cloudClearConfirmed,
      pendingClearCloud: config.pendingClearCloud,
      pendingRevoke: config.pendingRevoke,
      status: getStatus(),
    };
  }

  async function revoke(prevConfig) {
    const prev = prevConfig || config;
    fallbackSeq++;
    abortAllActiveTasks();
    let confirmed = true;
    const hasResidualCloud = Boolean(prev.cloudFallback || prev.pendingClearCloud || prev.pendingRevoke?.pairToken);
    const needsBridgeClear = Boolean(hasResidualCloud || (ws && wsAuthed));
    if (needsBridgeClear) {
      if (ws && wsAuthed && ws.readyState === WebSocket.OPEN) {
        confirmed = await new Promise((resolve) => {
          const timer = setTimeout(() => resolve(false), 1800);
          revokeWaiters.push((ok) => { clearTimeout(timer); resolve(ok); });
          ws.send(JSON.stringify({ type: "revoke" }));
        });
      } else {
        const targetPort = prev.pendingRevoke?.port || prev.port || 21891;
        const targetToken = prev.pendingRevoke?.pairToken || prev.pairToken;
        const res = await sendRevokeOnTempSocket(targetPort, targetToken);
        confirmed = res === "confirmed" || res === "invalid_token";
      }
    }
    disconnectSocket();

    if (!confirmed && hasResidualCloud) {
      const pending = prev.pendingRevoke || { port: prev.port || 21891, pairToken: prev.pairToken, at: Date.now() };
      config = { enabled: false, port: prev.port || 21891, pairToken: "", cloudFallback: false, pendingClearCloud: false, pendingRevoke: pending };
      state = "pending_revoke";
      lastError = "扩展已停用并终止任务，但本机 MCP 服务未运行，尚未确认清除本机云端兜底凭据。请重启服务自动清除，或在终端运行 node integrations/mcp/server.mjs --clear-cloud。";
      scheduleReconnect();
      return { confirmed: false, pendingRevoke: pending, status: getStatus() };
    }

    config = { enabled: false, port: prev.port || 21891, pairToken: "", cloudFallback: false, pendingClearCloud: false, pendingRevoke: null };
    state = "disabled";
    lastError = "";
    return { confirmed: true, pendingRevoke: null, status: getStatus() };
  }

  function getStatus() {
    return {
      enabled: config.enabled,
      port: config.port,
      hasPairToken: Boolean(config.pairToken),
      cloudFallback: config.cloudFallback,
      pendingClearCloud: Boolean(config.pendingClearCloud),
      pendingRevoke: Boolean(config.pendingRevoke?.pairToken),
      state,
      error: lastError,
    };
  }

  return { applyConfig, revoke, getStatus, runTool, abortAllActiveTasks };
}

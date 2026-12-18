import { Readability } from "@mozilla/readability";
import { createBiliClient } from "./bili-client.js";

const STORAGE_KEY = "mcp_bridge_v1";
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

export function createMcpBridgeClient({ serviceCall, version }) {
  const bili = createBiliClient({
    webFetch: (url, signal) => serviceCall({ type: "web", url }, { signal }),
  });

  const jobs = new Map();
  let config = { enabled: false, port: 21891, pairToken: "", cloudFallback: false };
  let ws = null;
  let state = "disabled"; // disabled | connecting | connected | auth_error | disconnected
  let lastError = "";
  let reconnectTimer = null;
  let reconnectDelay = 2000;
  let heartbeatTimer = null;

  function pruneOldJobs() {
    if (jobs.size <= MAX_BATCH_JOBS) return;
    const finished = [...jobs.values()]
      .filter((j) => j.status !== "running")
      .sort((a, b) => a.createdAt - b.createdAt);
    while (jobs.size > MAX_BATCH_JOBS && finished.length) {
      jobs.delete(finished.shift().id);
    }
  }

  async function saveToLibrary({ url, title, content = "", kind, type = "web", group_id = "default" }) {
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
    });
    return { id: saved.id, title: saved.title, group_id: saved.group_id, origin: saved.origin };
  }

  async function runTool(method, params = {}) {
    if (method === "list_groups") {
      const { groups = [] } = await serviceCall({ type: "api", method: "GET", path: "/api/groups" });
      return { groups, source: "extension" };
    }

    if (method === "search_saved") {
      const { items = [] } = await serviceCall({ type: "api", method: "GET", path: "/api/items" });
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
      const item = await serviceCall({ type: "api", method: "GET", path: "/api/item/" + id });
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
      return { saved: await saveToLibrary(params) };
    }

    if (method === "extract_article") {
      const targetUrl = String(params.url || "").trim();
      const r = await serviceCall({ type: "web", url: targetUrl });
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
        });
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
      return bili.getVideoInfo(params.video, params.page || 1);
    }

    if (method === "get_subtitle") {
      const res = await bili.getSubtitle(params.video, params.page || 1);
      let saved = null;
      if (params.save === true) {
        saved = await saveToLibrary({
          url: res.url,
          title: `${res.baseTitle} · ${res.suffix}`,
          content: res.content,
          kind: "subtitle",
          type: "bilibili",
          group_id: params.group_id,
        });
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
      });
      let saved = null;
      if (params.save === true) {
        saved = await saveToLibrary({
          url: res.url,
          title: `${res.baseTitle} · ${res.suffix}`,
          content: res.content,
          kind: "comments",
          type: "bilibili",
          group_id: params.group_id,
        });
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
      return bili.listUpVideos(params.up, params);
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
        });
        targets = upRes.videos.map((v) => v.url);
        if (!targets.length) throw new Error("该时间范围内未找到 UP 主投稿视频");
      }

      pruneOldJobs();
      const job = {
        id: crypto.randomUUID(),
        kind,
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
        const signal = job.controller.signal;
        for (const target of targets) {
          if (signal.aborted) break;
          try {
            let item;
            if (kind === "urls") {
              const r = await serviceCall({ type: "web", url: target }, { signal });
              if (r.status >= 400) throw new Error(`HTTP ${r.status}`);
              const article = parseArticleHtml(r.responseText, r.finalUrl || target);
              let saved = null;
              if (params.save === true) {
                saved = await saveToLibrary({
                  url: article.url, title: article.title, content: article.content,
                  kind: "web", type: "web", group_id: params.group_id,
                });
              }
              item = { target, url: article.url, title: article.title, site: article.site, content: article.content, saved };
            } else if (kind === "up_subtitles") {
              const res = await bili.getSubtitle(target, 1, signal);
              let saved = null;
              if (params.save === true) {
                saved = await saveToLibrary({
                  url: res.url, title: `${res.baseTitle} · ${res.suffix}`, content: res.content,
                  kind: "subtitle", type: "bilibili", group_id: params.group_id,
                });
              }
              item = { target, url: res.url, title: `${res.baseTitle} · ${res.suffix}`, stat: res.stat, content: res.content, saved };
            } else {
              const res = await bili.getComments(target, {
                maxMain: params.max_main_comments ?? 30,
                includeReplies: params.include_replies === true,
                maxRepliesPerComment: params.include_replies === true ? 5 : 0,
              }, signal);
              let saved = null;
              if (params.save === true) {
                saved = await saveToLibrary({
                  url: res.url, title: `${res.baseTitle} · ${res.suffix}`, content: res.content,
                  kind: "comments", type: "bilibili", group_id: params.group_id,
                });
              }
              item = { target, url: res.url, title: `${res.baseTitle} · ${res.suffix}`, stat: res.stat, content: res.content, saved };
            }
            job.results.push(item);
            job.succeeded++;
          } catch (err) {
            if (signal.aborted) break;
            job.errors.push({ target, error: String(err?.message || err).slice(0, 200) });
            job.failed++;
          } finally {
            if (!signal.aborted) job.done++;
          }
          if (!signal.aborted && job.done < job.total) {
            await new Promise((r) => setTimeout(r, kind === "urls" ? 200 : 500));
          }
        }
        job.status = signal.aborted ? "cancelled" : "completed";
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
      const page = job.results.slice(offset, offset + limit).map((r) => ({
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

    throw new Error("未知 MCP 工具：" + method);
  }

  async function pushCloudFallbackToSocket(socket) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (!config.cloudFallback) {
      socket.send(JSON.stringify({ type: "cloud_fallback", enabled: false }));
      return;
    }
    try {
      const creds = await serviceCall({ type: "mcp-cloud-creds" }, { settingsPage: true });
      if (creds?.endpoint && creds?.token) {
        socket.send(JSON.stringify({ type: "cloud_fallback", enabled: true, endpoint: creds.endpoint, token: creds.token }));
      } else {
        socket.send(JSON.stringify({ type: "cloud_fallback", enabled: false }));
      }
    } catch {
      socket.send(JSON.stringify({ type: "cloud_fallback", enabled: false }));
    }
  }

  function clearTimers() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  }

  function disconnectSocket(sendRevoke = false) {
    clearTimers();
    if (ws) {
      const current = ws;
      ws = null;
      try {
        if (sendRevoke && current.readyState === WebSocket.OPEN) {
          current.send(JSON.stringify({ type: "revoke" }));
        }
        current.close(1000, "disabled");
      } catch {}
    }
  }

  function scheduleReconnect() {
    if (!config.enabled || !config.pairToken || state === "auth_error") return;
    if (reconnectTimer) return;
    const wait = reconnectDelay;
    reconnectDelay = Math.min(15000, reconnectDelay * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, wait);
  }

  function connect() {
    clearTimers();
    if (!config.enabled || !config.pairToken) {
      disconnectSocket(false);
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

    socket.addEventListener("open", () => {
      if (ws !== socket) return;
      socket.send(JSON.stringify({ type: "auth", token: config.pairToken, version }));
    });

    socket.addEventListener("message", async (event) => {
      if (ws !== socket) return;
      let msg;
      try { msg = JSON.parse(String(event.data || "")); } catch { return; }

      if (msg.type === "auth_ok") {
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
        state = "auth_error";
        lastError = msg.error || "配对码校验失败";
        disconnectSocket(false);
        return;
      }

      if (msg.type === "ping") {
        socket.send(JSON.stringify({ type: "pong" }));
        return;
      }

      if (msg.type === "request" && typeof msg.id === "string") {
        try {
          const result = await runTool(msg.method, msg.params || {});
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "response", id: msg.id, result }));
          }
        } catch (err) {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "response", id: msg.id, error: String(err?.message || err).slice(0, 400) }));
          }
        }
      }
    });

    socket.addEventListener("close", () => {
      if (ws !== socket) return;
      ws = null;
      clearTimers();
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

  async function loadAndConnect() {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    const saved = stored?.[STORAGE_KEY];
    if (saved && typeof saved === "object") {
      config = {
        enabled: saved.enabled === true,
        port: Number(saved.port) || 21891,
        pairToken: String(saved.pairToken || ""),
        cloudFallback: saved.cloudFallback === true,
      };
    }
    if (config.enabled && config.pairToken) connect();
    else state = "disabled";
  }

  async function updateConfig(next) {
    const port = Number(next?.port) || 21891;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("端口号需在 1024 ~ 65535 之间");
    }
    const pairToken = next?.pairToken !== undefined && next.pairToken !== ""
      ? String(next.pairToken).trim()
      : config.pairToken;
    const enabled = next?.enabled === true;
    if (enabled && pairToken.length < 16) {
      throw new Error("请粘贴本机 MCP 配对码（运行 node integrations/mcp/server.mjs --pair 获取）");
    }
    const cloudFallback = enabled && next?.cloudFallback === true;
    const changedConn = enabled !== config.enabled || port !== config.port || pairToken !== config.pairToken;
    config = { enabled, port, pairToken, cloudFallback };
    await chrome.storage.local.set({ [STORAGE_KEY]: config });
    reconnectDelay = 2000;
    if (!enabled) {
      disconnectSocket(true);
      state = "disabled";
      lastError = "";
    } else if (changedConn || !ws || ws.readyState !== WebSocket.OPEN) {
      disconnectSocket(false);
      connect();
    } else {
      await pushCloudFallbackToSocket(ws);
    }
    return getStatus();
  }

  async function revoke() {
    config = { enabled: false, port: config.port || 21891, pairToken: "", cloudFallback: false };
    await chrome.storage.local.set({ [STORAGE_KEY]: config });
    disconnectSocket(true);
    state = "disabled";
    lastError = "";
    return getStatus();
  }

  function getStatus() {
    return {
      enabled: config.enabled,
      port: config.port,
      hasPairToken: Boolean(config.pairToken),
      cloudFallback: config.cloudFallback,
      state,
      error: lastError,
    };
  }

  return { loadAndConnect, updateConfig, revoke, getStatus, runTool };
}

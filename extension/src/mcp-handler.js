import { Readability } from "@mozilla/readability";
import { createBiliClient } from "./bili-client.js";
import { createMcpAuth } from "./mcp-auth.js";
import { formatReadItemResult, searchCollectionItems, sliceItemContent } from "../../integrations/mcp/shared/collection-query.mjs";

const MAX_BATCH_JOBS = 10;

function sliceText(text, cursor = 0, maxChars = 12000) {
  return sliceItemContent(text, cursor, maxChars, { minChars: 200, maxLimit: 20000 });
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
// All persistence is owned by background.js via onPersistConfig.
export function createMcpBridgeClient({ serviceCall, version, onPersistConfig } = {}) {
  const bili = createBiliClient({
    webFetch: (url, signal) => serviceCall({ type: "web", url }, { signal }),
  });

  const jobs = new Map();
  const activeCalls = new Map();

  function abortAllActiveTasks({ clearJobs = false } = {}) {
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
    if (clearJobs) jobs.clear();
  }

  const auth = createMcpAuth({
    version,
    readCloudCreds: () => serviceCall({ type: "mcp-cloud-creds" }, { settingsPage: true }),
    onPersistConfig,
    onAbortTasks: abortAllActiveTasks,
    onCancel: (id) => {
      const ctrl = activeCalls.get(id);
      if (ctrl) {
        try { ctrl.abort(); } catch {}
        activeCalls.delete(id);
      }
    },
    onRequest: async (socket, msg, epoch) => {
      const ctrl = new AbortController();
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
    },
  });

  function assertAuthorized(epoch, signal) {
    if (signal?.aborted) throw new Error("请求已取消");
    if (!auth.isAuthorized(epoch)) {
      throw new Error("MCP 授权已撤销，操作已终止");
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

  async function runTool(method, params = {}, { signal, epoch = auth.getEpoch() } = {}) {
    assertAuthorized(epoch, signal);

    if (method === "list_groups") {
      const { groups = [] } = await serviceCall({ type: "api", method: "GET", path: "/api/groups" }, { signal });
      return { groups, source: "extension" };
    }

    if (method === "search_saved") {
      const { items = [] } = await serviceCall({ type: "api", method: "GET", path: "/api/items" }, { signal });
      return searchCollectionItems(items, { ...params, source: "extension" });
    }

    if (method === "read_saved") {
      const id = String(params.id || "");
      if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("请提供有效的 32 位条目 ID。");
      const item = await serviceCall({ type: "api", method: "GET", path: "/api/item/" + id }, { signal });
      return formatReadItemResult(item, { cursor: params.cursor, max_chars: params.max_chars || 8000, source: "extension" });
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
          if (jobSignal.aborted || !auth.isAuthorized(job.epoch)) {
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
            if (jobSignal.aborted || !auth.isAuthorized(job.epoch)) break;
            job.results.push(item);
            job.succeeded++;
            job.done++;
          } catch (err) {
            if (jobSignal.aborted || !auth.isAuthorized(job.epoch)) break;
            job.errors.push({ target, error: String(err?.message || err).slice(0, 200) });
            job.failed++;
            job.done++;
          }
          if (!jobSignal.aborted && auth.isAuthorized(job.epoch) && job.done < job.total) {
            await new Promise((r) => {
              const t = setTimeout(r, kind === "urls" ? 200 : 500);
              jobSignal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true });
            });
          }
        }
        job.status = (jobSignal.aborted || !auth.isAuthorized(job.epoch)) ? "cancelled" : "completed";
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

  return {
    pairWithCode: auth.pairWithCode,
    applyConfig: auth.applyConfig,
    syncCloudFallback: auth.syncCloudFallback,
    revoke: auth.revoke,
    getStatus: auth.getStatus,
    runTool,
    abortAllActiveTasks,
  };
}

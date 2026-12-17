// Webbin Worker — 油猴脚本与 PC 归档脚本的共享后端
// KV 结构:
//   settings      → { api_base, api_key, model }
//   item:<id>     → { id, url, title, site, type, content, created_at,
//                     summary?, summarized_at?, status, archive? }
// 鉴权:请求头 x-token === 环境变量 TOKEN(部署前在 wrangler.toml 里修改)
// /userscript.user.js 为公开路由(免鉴权),部署即最新,替代 jsDelivr 分发

import { collection, LibraryError, newId, getGroups, groupResolver, parseKind, mapLimit } from "./userscript/src/core/collection.js";
import userscriptSource from "./userscript/webbin.user.js";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "content-type,x-token",
  "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
};

const SUMMARY_PROMPT = [
  "你是一个信息整理助手。用户会给你一篇网页正文,请用中文输出结构化总结,格式为:",
  "## 核心结论\n(1-3 句话说清这个内容讲什么、价值在哪)",
  "## 要点\n(- 按逻辑顺序列出 3-8 个关键要点,保留具体数据/结论/方法名,不要空泛)",
  "## 值得记住的细节\n(可选,最多 3 条,如金句、工具名、引用来源)",
  "只输出总结本身,不要复述原文。",
].join("\n");

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function bad(msg, status = 400) {
  return json({ error: msg }, status);
}

function maskKey(key) {
  if (!key) return "";
  return key.length <= 6 ? "***" : key.slice(0, 3) + "***" + key.slice(-4);
}

async function getSettings(KV) {
  const s = await KV.get("settings", "json");
  return s || { api_base: "", api_key: "", model: "" };
}

// ---- 同步接口(方案 A CF 仅后端) ----
// 一致性边界:CF Workers KV 为最终一致性存储(读取可能短暂返回旧值,通常最长约 60s),
// 且免费 KV 不提供原子比较交换。因此:
//   1) library_id 存于固定 KV key,首次 GET /api/sync/info 生成后持久化,与口令/TOKEN 无关;
//      极端并发首次请求可能各生成一次并后写覆盖,客户端应重新拉取核对。
//   2) 同 ID 去重/冲突检测为"先读后写",无法防止并发首次写入不同内容时的后写覆盖;
//      客户端重试必须复用同一 ID 与内容,响应丢失时先核对 info 和 GET /api/item/:id,
//      不能因列表暂未出现就换新 ID 重传。
//   3) 分组同样存于 KV,并发上传同名分组可能产生重复组或短暂看不到新组,顺序重试会复用同名组。
// 不依赖 Durable Objects 等付费/额外服务,保持 Workers Free 可用。
const LIBRARY_KEY = "sync:library_id";
const TOMBSTONE_PREFIX = "del:";
const TOMBSTONE_TTL_SEC = 30 * 24 * 3600;
const SYNC_ID_RE = /^[a-f0-9]{32}$/;
const SYNC_ITEM_KEYS = new Set([
  "id", "url", "title", "site", "type", "content",
  "created_at", "group_id", "kind", "summary", "summarized_at",
]);
const SYNC_MAX_URL = 4096;
const SYNC_MAX_TITLE = 500;
const SYNC_MAX_SITE = 255;
const SYNC_MAX_CONTENT = 4 * 1024 * 1024;
const SYNC_MAX_SUMMARY = 100000;
const SYNC_MAX_GROUP_ID = 64;
const SYNC_MAX_GROUP_NAME = 50;
const SYNC_MAX_GROUPS = 50;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function validateSyncItem(raw) {
  if (!isPlainObject(raw)) return { ok: false, error: "item 必须是对象" };
  for (const key of Object.keys(raw)) {
    if (!SYNC_ITEM_KEYS.has(key)) return { ok: false, error: "item 含不允许的字段: " + key };
  }
  if (typeof raw.id !== "string" || !SYNC_ID_RE.test(raw.id)) {
    return { ok: false, error: "item.id 不合法(需 32 位小写十六进制)" };
  }
  if (typeof raw.url !== "string") return { ok: false, error: "item.url 不合法" };
  const url = raw.url.trim();
  if (!url || url.length > SYNC_MAX_URL) return { ok: false, error: "item.url 不合法或过长" };
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) return { ok: false, error: "item.url 仅支持 http/https" };
  } catch {
    return { ok: false, error: "item.url 不合法" };
  }
  if (typeof raw.title !== "string" || raw.title.length > SYNC_MAX_TITLE) {
    return { ok: false, error: "item.title 不合法(需字符串且不超过 500 字符)" };
  }
  if (typeof raw.site !== "string" || !raw.site.trim() || raw.site.length > SYNC_MAX_SITE) {
    return { ok: false, error: "item.site 不合法(需非空字符串且不超过 255 字符)" };
  }
  if (raw.type !== "web" && raw.type !== "bilibili") {
    return { ok: false, error: "item.type 仅支持 web 或 bilibili" };
  }
  if (typeof raw.content !== "string" || raw.content.length > SYNC_MAX_CONTENT) {
    return { ok: false, error: "item.content 不合法或超过上限" };
  }
  if (typeof raw.created_at !== "number" || !Number.isSafeInteger(raw.created_at) || raw.created_at < 0) {
    return { ok: false, error: "item.created_at 不合法" };
  }
  if (typeof raw.group_id !== "string") return { ok: false, error: "item.group_id 不合法" };
  const localGroupId = raw.group_id.trim();
  if (!localGroupId || localGroupId.length > SYNC_MAX_GROUP_ID || CONTROL_CHARS_RE.test(localGroupId)) {
    return { ok: false, error: "item.group_id 不合法" };
  }
  const kindRes = parseKind(raw.kind);
  if (!kindRes.ok) return kindRes;
  let summary = "";
  if (raw.summary != null) {
    if (typeof raw.summary !== "string" || raw.summary.length > SYNC_MAX_SUMMARY) {
      return { ok: false, error: "item.summary 不合法或超过上限" };
    }
    summary = raw.summary;
  }
  let summarizedAt = 0;
  if (raw.summarized_at != null) {
    if (typeof raw.summarized_at !== "number" || !Number.isSafeInteger(raw.summarized_at) || raw.summarized_at < 0) {
      return { ok: false, error: "item.summarized_at 不合法" };
    }
    summarizedAt = raw.summarized_at;
  }
  return {
    ok: true,
    value: {
      id: raw.id,
      url,
      title: raw.title,
      site: raw.site,
      type: raw.type,
      content: raw.content,
      created_at: raw.created_at,
      local_group_id: localGroupId,
      kind: kindRes.value,
      summary,
      summarized_at: summarizedAt,
    },
  };
}

function parseSyncGroupName(raw, localGroupId) {
  if (raw == null) {
    return localGroupId === "default"
      ? { ok: true, value: null }
      : { ok: false, error: "非默认分组必须提供 group_name" };
  }
  if (typeof raw !== "string") return { ok: false, error: "group_name 不合法" };
  const name = raw.trim();
  if (!name) {
    return localGroupId === "default"
      ? { ok: true, value: null }
      : { ok: false, error: "非默认分组必须提供 group_name" };
  }
  if (name === "默认" || name === "default") return { ok: true, value: null };
  if (name.length > SYNC_MAX_GROUP_NAME) {
    return { ok: false, error: "group_name 过长(最多 50 字符)" };
  }
  if (CONTROL_CHARS_RE.test(name)) return { ok: false, error: "group_name 不合法" };
  return { ok: true, value: name };
}

async function getLibraryId(KV) {
  const id = await KV.get(LIBRARY_KEY);
  return typeof id === "string" && SYNC_ID_RE.test(id) ? id : null;
}

async function getOrCreateLibraryId(KV) {
  const existing = await getLibraryId(KV);
  if (existing) return existing;
  const id = newId();
  await KV.put(LIBRARY_KEY, id);
  return id;
}

async function resolveSyncGroup(KV, name) {
  if (name == null) return { ok: true, id: "default" };
  const groups = await getGroups(KV);
  const found = groups.find((g) => g && g.name === name);
  if (found && typeof found.id === "string" && found.id) return { ok: true, id: found.id };
  if (groups.length >= SYNC_MAX_GROUPS) {
    return { ok: false, error: "分组数量已达上限(50)" };
  }
  const id = newId();
  groups.push({ id, name });
  await KV.put("groups", JSON.stringify(groups));
  return { ok: true, id };
}

// Read-only migration. Bound the work per request even for old libraries
// without KV metadata. Never send the full collection to the browser.
async function exportPage(KV, params) {
  const library_id = await getLibraryId(KV);
  if (!library_id || params.get("library_id") !== library_id) return bad("资料库已更换，请重新连接", 409);
  const id = params.get("id");
  const cursor = params.get("cursor") || "";
  if (cursor.length > 2048 || (id !== null && (!SYNC_ID_RE.test(id) || cursor))) return bad("无效的条目或分页参数");
  const groups = await getGroups(KV);
  const read = async key => {
    const record = await KV.get(key, "json");
    if (!record || key !== "item:" + record.id || !SYNC_ID_RE.test(record.id)) return null;
    const group = groups.find(g => g.id === record.group_id);
    const {id, title, url, type, site, created_at, kind, content, summary, summarized_at, status, archive} = record;
    const item = {id, title, url, type, site, created_at, kind, content, summary, summarized_at, status,
      group_id:group?.id || "default", archive:typeof archive === "string" ? archive : null};
    return {item, group:group ? {id:group.id, name:group.name} : null};
  };
  if (id) {
    const result = await read("item:" + id);
    if (!result) return bad("云端未找到该条目，请刷新清单", 404);
    return json({library_id, ...result});
  }
  const page = await KV.list({prefix:"item:", limit:10, ...(cursor ? {cursor} : {})});
  const items = await mapLimit(page.keys, 2, async ({name}) => {
    const row = await read(name);
    if (!row) return null;
    const {id, title, created_at, kind, type} = row.item;
    return {id, title, created_at, kind, type, group_name:row.group?.name || "",
      bytes:new TextEncoder().encode(JSON.stringify(row.item)).byteLength};
  });
  return json({library_id, items:items.filter(Boolean), cursor:page.list_complete ? "" : page.cursor});
}

async function recordTombstone(KV, id, deletedAt = Date.now()) {
  const ts = typeof deletedAt === "number" && Number.isSafeInteger(deletedAt) && deletedAt > 0 ? deletedAt : Date.now();
  await KV.put(TOMBSTONE_PREFIX + id, JSON.stringify({ id, deleted_at: ts }), { expirationTtl: TOMBSTONE_TTL_SEC });
  return ts;
}

async function listKeysByPrefix(KV, prefix) {
  const out = [];
  let cursor;
  do {
    const page = await KV.list({ prefix, cursor });
    out.push(...page.keys.map((k) => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

function summarizeSnapshotItem(it, resolveGroup) {
  const cleanSummary = it.summary ? String(it.summary).slice(0, 320) : "";
  return {
    id: it.id,
    url: it.url,
    title: it.title,
    site: it.site,
    type: it.type,
    ...(it.kind !== undefined ? { kind: it.kind } : {}),
    group_id: resolveGroup(it),
    created_at: it.created_at,
    updated_at: it.updated_at || it.summarized_at || it.created_at || 0,
    group_updated_at: it.group_updated_at || it.updated_at || it.created_at || 0,
    summarized_at: it.summarized_at || 0,
    has_content: !!it.content,
    has_summary: !!it.summary,
    summary: cleanSummary,
    status: it.status || "pending",
    archive: typeof it.archive === "string" ? it.archive : null,
  };
}

async function syncSnapshot(KV, params) {
  const library_id = await getLibraryId(KV);
  if (!library_id || params.get("library_id") !== library_id) return bad("资料库已更换，请重新连接", 409);
  const [groups, itemKeys, delKeys] = await Promise.all([
    getGroups(KV),
    listKeysByPrefix(KV, "item:"),
    listKeysByPrefix(KV, TOMBSTONE_PREFIX),
  ]);
  const validGroups = new Set(groups.map((g) => g.id));
  const resolveGroup = (it) => {
    const g = (it && it.group_id) || "default";
    return g === "default" || validGroups.has(g) ? g : "default";
  };
  const items = (await mapLimit(itemKeys, 16, async (key) => {
    const it = await KV.get(key, "json");
    if (!it || key !== "item:" + it.id || !SYNC_ID_RE.test(it.id)) return null;
    return summarizeSnapshotItem(it, resolveGroup);
  })).filter(Boolean);
  items.sort((a, b) => b.created_at - a.created_at);
  const deleted = (await mapLimit(delKeys, 16, async (key) => {
    const rec = await KV.get(key, "json");
    if (!rec || !SYNC_ID_RE.test(rec.id)) return null;
    return { id: rec.id, deleted_at: Number(rec.deleted_at) || 0 };
  })).filter(Boolean);
  return json({ library_id, server_time: Date.now(), groups, items, deleted });
}

function sameSyncContent(existing, incoming) {
  return existing.id === incoming.id
    && existing.url === incoming.url
    && existing.title === incoming.title
    && existing.site === incoming.site
    && existing.type === incoming.type
    && existing.content === incoming.content
    && existing.created_at === incoming.created_at
    && (existing.kind || "") === (incoming.kind || "");
}

async function callLLM(settings, system, user, requestFetch = fetch) {
  const base = settings.api_base.replace(/\/+$/, "");
  const resp = await requestFetch(base + "/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + settings.api_key,
    },
    body: JSON.stringify({
      model: settings.model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      temperature: 0.3,
    }),
  });
  if (!resp.ok) {
    throw new Error(`LLM 接口返回 ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  }
  const data = await resp.json();
  const content = data.choices?.[0]?.message?.content?.trim();
  if (!content) throw new Error("LLM 返回了空内容");
  return content;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: JSON_HEADERS });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const KV = env.KV;
    const requestFetch = env.fetch ?? fetch;

    if (path === "/") {
      return json({ app: "webbin", ok: true, hint: "服务正常,请通过油猴脚本或 PC 脚本访问" });
    }

    // 油猴脚本分发(公开):版本检查与安装都指向这里,部署即最新
    if (path === "/userscript.user.js") {
      const source = userscriptSource.replace(/^\/\/ @updateURL\s+\S+/m, "// @updateURL    /userscript.user.js");
      return new Response(source, {
        headers: {
          "content-type": "text/javascript; charset=utf-8",
          "cache-control": "no-cache",
          "access-control-allow-origin": "*",
        },
      });
    }

    // 鉴权
    const token = request.headers.get("x-token") || url.searchParams.get("token");
    if (!env.TOKEN || token !== env.TOKEN) return bad("token 无效", 401);

    // ---- 同步:库信息(服务端生成并持久化,与口令无关) ----
    if (path === "/api/sync/info" && request.method === "GET") {
      const library_id = await getOrCreateLibraryId(KV);
      return json({ version: 1, library_id });
    }

    if (path === "/api/sync/export" && request.method === "GET") {
      const result = await exportPage(KV, url.searchParams);
      result.headers.set("cache-control", "private, no-store");
      return result;
    }

    // ---- 同步:全量轻量快照(元数据 + 分组 + 30 天删除墓碑) ----
    if (path === "/api/sync/snapshot" && request.method === "GET") {
      const result = await syncSnapshot(KV, url.searchParams);
      result.headers.set("cache-control", "private, no-store");
      return result;
    }

    // ---- 同步:删除条目并写墓碑(幂等) ----
    if (path === "/api/sync/delete" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return bad("请求体不是合法 JSON"); }
      if (!isPlainObject(body)) return bad("请求体必须是对象");
      if (typeof body.library_id !== "string" || !SYNC_ID_RE.test(body.library_id)) return bad("library_id 不合法");
      const libraryId = await getLibraryId(KV);
      if (!libraryId || body.library_id !== libraryId) return bad("library_id 不匹配", 409);
      if (typeof body.id !== "string" || !SYNC_ID_RE.test(body.id)) return bad("id 不合法");
      const existing = await KV.get("item:" + body.id, "json");
      if (existing) await KV.delete("item:" + body.id);
      const deleted_at = await recordTombstone(KV, body.id, body.deleted_at);
      return json({ ok: true, id: body.id, library_id: libraryId, deleted_at });
    }

    // ---- 同步:字段级 LWW 元数据合并(标题/分组/总结/状态) ----
    if (path === "/api/sync/patch" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch { return bad("请求体不是合法 JSON"); }
      if (!isPlainObject(body)) return bad("请求体必须是对象");
      if (typeof body.library_id !== "string" || !SYNC_ID_RE.test(body.library_id)) return bad("library_id 不合法");
      const libraryId = await getLibraryId(KV);
      if (!libraryId || body.library_id !== libraryId) return bad("library_id 不匹配", 409);
      if (typeof body.id !== "string" || !SYNC_ID_RE.test(body.id)) return bad("id 不合法");
      const existing = await KV.get("item:" + body.id, "json");
      if (!existing) {
        const tomb = await KV.get(TOMBSTONE_PREFIX + body.id, "json");
        if (tomb) return json({ error: "云端条目已删除", deleted: true, deleted_at: tomb.deleted_at }, 410);
        return bad("条目不存在", 404);
      }
      const nowTs = Date.now();
      const inUpdatedAt = typeof body.updated_at === "number" && Number.isSafeInteger(body.updated_at) && body.updated_at > 0
        ? body.updated_at : nowTs;
      const prevUpdatedAt = existing.updated_at || existing.created_at || 0;
      let changed = false;

      if (body.title !== undefined) {
        if (typeof body.title !== "string" || body.title.length > SYNC_MAX_TITLE) return bad("title 不合法");
        if (inUpdatedAt >= prevUpdatedAt && body.title !== existing.title) {
          existing.title = body.title;
          changed = true;
        }
      }
      if (body.group_name !== undefined || body.group_id !== undefined) {
        const inGroupAt = typeof body.group_updated_at === "number" && Number.isSafeInteger(body.group_updated_at) && body.group_updated_at > 0
          ? body.group_updated_at : inUpdatedAt;
        const prevGroupAt = existing.group_updated_at || existing.updated_at || existing.created_at || 0;
        if (inGroupAt >= prevGroupAt) {
          const groupCheck = parseSyncGroupName(body.group_name, body.group_id || "default");
          if (!groupCheck.ok) return bad(groupCheck.error);
          const groupRes = await resolveSyncGroup(KV, groupCheck.value);
          if (!groupRes.ok) return bad(groupRes.error);
          if (existing.group_id !== groupRes.id || existing.group_updated_at !== inGroupAt) {
            existing.group_id = groupRes.id;
            existing.group_updated_at = inGroupAt;
            changed = true;
          }
        }
      }
      if (body.summary !== undefined) {
        if (typeof body.summary !== "string" || body.summary.length > SYNC_MAX_SUMMARY) return bad("summary 不合法");
        const inSumAt = typeof body.summarized_at === "number" && Number.isSafeInteger(body.summarized_at) && body.summarized_at >= 0
          ? body.summarized_at : nowTs;
        const prevSumAt = existing.summarized_at || 0;
        if (body.summary && (!existing.summary || inSumAt >= prevSumAt)) {
          existing.summary = body.summary;
          existing.summarized_at = inSumAt || nowTs;
          changed = true;
        }
      }
      if (body.status !== undefined) {
        const nextStatus = body.status === "archived" ? "archived" : "pending";
        if (inUpdatedAt >= prevUpdatedAt && existing.status !== nextStatus) {
          existing.status = nextStatus;
          if (body.archive !== undefined) existing.archive = typeof body.archive === "string" ? body.archive : null;
          changed = true;
        }
      }
      if (changed) {
        existing.updated_at = Math.max(prevUpdatedAt, inUpdatedAt, existing.group_updated_at || 0, existing.summarized_at || 0);
        await KV.put("item:" + existing.id, JSON.stringify(existing));
      }
      const resolveGroup = await groupResolver(KV);
      return json({ ok: true, id: existing.id, library_id: libraryId, item: summarizeSnapshotItem(existing, resolveGroup) });
    }

    // ---- 同步:上传条目(保留本地 ID/创建时间,按 group_name 映射分组) ----
    if (path === "/api/sync/items" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return bad("请求体不是合法 JSON");
      }
      if (!isPlainObject(body)) return bad("请求体必须是对象");
      if (typeof body.library_id !== "string" || !SYNC_ID_RE.test(body.library_id)) {
        return bad("library_id 不合法");
      }
      const libraryId = await getLibraryId(KV);
      if (!libraryId || body.library_id !== libraryId) return bad("library_id 不匹配", 409);
      const checked = validateSyncItem(body.item);
      if (!checked.ok) return bad(checked.error);
      const item = checked.value;
      const groupCheck = parseSyncGroupName(body.group_name, item.local_group_id);
      if (!groupCheck.ok) return bad(groupCheck.error);

      const existing = await KV.get("item:" + item.id, "json");
      if (existing) {
        if (!sameSyncContent(existing, item)) return bad("同 ID 条目内容不同,拒绝覆盖", 409);
        const resolveGroup = await groupResolver(KV);
        return json({
          ok: true,
          id: item.id,
          library_id: libraryId,
          duplicate: true,
          group_id: resolveGroup(existing),
        });
      }

      const groupRes = await resolveSyncGroup(KV, groupCheck.value);
      if (!groupRes.ok) return bad(groupRes.error);
      const record = {
        id: item.id,
        url: item.url,
        title: item.title,
        site: item.site,
        type: item.type,
        content: item.content,
        group_id: groupRes.id,
        created_at: item.created_at,
        summary: item.summary,
        summarized_at: item.summarized_at,
        status: "pending",
        archive: null,
      };
      if (item.kind !== undefined) record.kind = item.kind;
      await KV.put("item:" + record.id, JSON.stringify(record));
      if (await KV.get(TOMBSTONE_PREFIX + record.id)) await KV.delete(TOMBSTONE_PREFIX + record.id);
      return json({
        ok: true,
        id: record.id,
        library_id: libraryId,
        duplicate: false,
        group_id: groupRes.id,
      });
    }

    // 安装脚本、扩展和 Worker 共用收藏语义。鉴权只在服务入口处理。
    if (/^\/api\/(?:save|items|item\/[a-f0-9]+|groups|group\/assign|kb\/metadata)$/.test(path)) {
      try {
        const body = request.method === "POST" ? await request.json() : {};
        const result = await collection(KV, request.method, path, body || {}, url.searchParams);
        if (result !== undefined) {
          const mDel = request.method === "DELETE" && path.match(/^\/api\/item\/([a-f0-9]{32})$/);
          if (mDel) await recordTombstone(KV, mDel[1]);
          return json(result);
        }
      } catch (error) {
        if (error instanceof LibraryError) return bad(error.message, error.status);
        if (error instanceof SyntaxError) return bad("请求体不是合法 JSON");
        throw error;
      }
    }

    // ---- 手动生成总结 ----
    if (path === "/api/summarize" && request.method === "POST") {
      try {
        const { id } = await request.json();
        const it = await KV.get("item:" + id, "json");
        if (!it) return bad("条目不存在", 404);
        if (!it.content) return bad("该条目没有正文(B站视频请等 PC 归档时生成字幕总结)");
        const settings = await getSettings(KV);
        if (!settings.api_base || !settings.api_key || !settings.model)
          return bad("请先在设置中配置 api_base / api_key / model");
        const summary = await callLLM(settings, SUMMARY_PROMPT, `标题:${it.title}\n\n${it.content}`, requestFetch);
        it.summary = summary;
        it.summarized_at = Date.now();
        it.updated_at = Math.max(it.updated_at || 0, it.summarized_at);
        await KV.put("item:" + id, JSON.stringify(it));
        return json({ summary });
      } catch (e) {
        return bad("总结生成失败: " + e.message, 502);
      }
    }

    // ---- PC 归档回写状态(可附带总结) ----
    if (path === "/api/status" && request.method === "POST") {
      const body = await request.json();
      const it = await KV.get("item:" + body.id, "json");
      if (!it) return bad("条目不存在", 404);
      it.status = body.status === "pending" ? "pending" : "archived";
      it.archive = body.archive || null;
      if (body.summary) {
        it.summary = body.summary;
        it.summarized_at = Date.now();
      }
      await KV.put("item:" + body.id, JSON.stringify(it));
      return json({ ok: true });
    }

    // ---- 知识库对话代理(原生工具调用;messages 由油猴端组装,服务端只校验并转发) ----
    if (path === "/api/chat" && request.method === "POST") {
      const body = await request.json();
      const msgs = Array.isArray(body.messages) ? body.messages : null;
      if (!msgs || !msgs.length || msgs.length > 64) return bad("messages 不合法(1~64 条)");
      for (const m of msgs) {
        if (!m || !["system", "user", "assistant", "tool"].includes(m.role)) return bad("消息 role 不合法");
        if (typeof m.content !== "string" || m.content.length > 200000) return bad("消息内容过大");
        if (m.role === "tool" && typeof m.tool_call_id !== "string") return bad("tool 消息缺少 tool_call_id");
      }
      let tools = null;
      if (body.tools != null) {
        if (!Array.isArray(body.tools) || body.tools.length > 32) return bad("tools 不合法");
        for (const t of body.tools) {
          if (!t || t.type !== "function" || !t.function
            || typeof t.function.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(t.function.name)
            || (t.function.parameters != null && typeof t.function.parameters !== "object")) {
            return bad("tools 条目不合法");
          }
        }
        tools = body.tools;
      }
      const settings = await getSettings(KV);
      if (!settings.api_base || !settings.api_key) return bad("请先在设置中配置 api_base / api_key");
      const model = typeof body.model === "string" && body.model.trim() ? body.model.trim().slice(0, 200) : settings.model;
      if (!model) return bad("未配置模型,请先在设置中选择模型");
      const payload = { model, messages: msgs };
      if (tools) {
        payload.tools = tools;
        // tool_choice 只放行客户端的 "none"(强制文本收尾),其余一律 auto——
        // 显式声明是因为部分中转站不默认按 auto 处理
        payload.tool_choice = body.tool_choice === "none" ? "none" : "auto";
      }
      if (JSON.stringify(payload).length > 600000) return bad("请求过大,请缩小对话范围或开新会话");
      const base = settings.api_base.replace(/\/+$/, "");
      try {
        const resp = await requestFetch(base + "/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer " + settings.api_key },
          body: JSON.stringify(payload),
        });
        const text = await resp.text();
        if (!resp.ok) return bad(`模型接口返回 ${resp.status}: ${text.slice(0, 300)}`, 502);
        // 透传原文,保留 assistant.tool_calls 等字段
        return new Response(text, { status: 200, headers: JSON_HEADERS });
      } catch (e) {
        return bad("模型请求失败: " + e.message, 502);
      }
    }

    // ---- LLM 设置 ----
    if (path === "/api/settings") {
      const settings = await getSettings(KV);
      if (request.method === "GET") {
        return json({
          api_base: settings.api_base,
          model: settings.model,
          api_key_masked: maskKey(settings.api_key),
          configured: !!(settings.api_base && settings.api_key && settings.model),
        });
      }
      if (request.method === "POST") {
        const body = await request.json();
        const next = {
          api_base: String(body.api_base ?? settings.api_base).trim(),
          // key 传空/掩码/未变时保留原值
          api_key:
            !body.api_key || body.api_key.includes("***") ? settings.api_key : String(body.api_key).trim(),
          model: String(body.model ?? settings.model).trim(),
        };
        await KV.put("settings", JSON.stringify(next));
        return json({ ok: true, api_key_masked: maskKey(next.api_key) });
      }
    }

    // ---- 拉取模型列表(Worker 代理,避免浏览器 CORS) ----
    if (path === "/api/models" && request.method === "POST") {
      const settings = await getSettings(KV);
      if (!settings.api_base || !settings.api_key) return bad("请先保存 api_base 和 api_key");
      try {
        const base = settings.api_base.replace(/\/+$/, "");
        const resp = await requestFetch(base + "/models", {
          headers: { authorization: "Bearer " + settings.api_key },
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        const models = (data.data || []).map((x) => x.id).filter(Boolean).sort();
        return json({ models, current: settings.model });
      } catch (e) {
        return bad("拉取模型列表失败: " + e.message + "(可直接手动输入模型名)");
      }
    }

    return bad("接口不存在: " + path, 404);
  },
};

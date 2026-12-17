import { collection, getGroups, kinds, LibraryError, listItems, mapLimit, newId, parseKind } from "./collection.js";
import { backupVolumes, jsonSize, MAX_BYTES } from "./backup.js";
import {
  acctBodyKey, acctGroupsKey, acctMetaKey, acctOpKey, createUploads,
} from "./uploads.js";

function describe(item) {
  const { id, url, title, site, type, created_at, group_id, status, archive } = item;
  const kind = kinds.includes(item.kind) ? item.kind : (!item.content ? "link" : type === "web" ? "web" : "other");
  return {
    id, url, title, site, type, created_at, group_id: group_id || "default",
    status: status || "pending", archive: typeof archive === "string" ? archive : null,
    kind, bytes: jsonSize(item),
    has_content: !!item.content, has_summary: !!item.summary,
    summary: item.summary ? String(item.summary).slice(0, 320) : "",
    updated_at: item.updated_at || item.summarized_at || created_at || 0,
    group_updated_at: item.group_updated_at || item.updated_at || created_at || 0,
    summarized_at: item.summarized_at || 0,
  };
}

// Shared unified library:
// - `local` space: item:<id>, meta:<id>, groups (100% compatible with v0.9.5/v0.10.0 & backup)
// - `account` space: acct:<library_id>:* (isolated per Worker library_id, auto-synced, cleanly wiped on disconnect/switch)
export function createLibrary(store, transport, options = {}) {
  const uploads = createUploads(store, transport, options);
  const now = options.now || Date.now;

  async function localMetadata(id, recount = false) {
    const key = "meta:" + id;
    const cached = !recount && await store.get(key, "json");
    if (cached) return cached;
    const item = await store.get("item:" + id, "json");
    if (!item) return null;
    const row = describe(item);
    await store.put(key, JSON.stringify(row));
    return row;
  }

  async function localIndex(recount = false) {
    const rows = await mapLimit(await listItems(store), 12, (id) => localMetadata(id, recount));
    return rows.filter(Boolean);
  }

  async function mergedGroups(cfg) {
    const localGroups = await getGroups(store);
    if (!cfg) {
      return {
        groups: localGroups,
        localGroups,
        cloudGroups: [],
        localToUnified: new Map(localGroups.map((g) => [g.id, g.id])),
      };
    }
    const cloudGroups = ((await store.get(acctGroupsKey(cfg.library), "json")) || [])
      .filter((g) => g && g.id && g.id !== "default" && !g.builtin);
    const byName = new Map(cloudGroups.map((g) => [g.name, g.id]));
    const localToUnified = new Map();
    const extraLocal = [];
    for (const lg of localGroups) {
      if (byName.has(lg.name)) {
        localToUnified.set(lg.id, byName.get(lg.name));
      } else {
        localToUnified.set(lg.id, lg.id);
        extraLocal.push(lg);
      }
    }
    return {
      groups: [...cloudGroups, ...extraLocal],
      localGroups,
      cloudGroups,
      localToUnified,
    };
  }

  async function persistLocal(item) {
    await store.batch([
      ["meta:" + item.id, JSON.stringify(describe(item))],
      ["item:" + item.id, JSON.stringify(item)],
    ]);
  }

  async function persistAccountNew(cfg, item) {
    const ts = now();
    const meta = {
      ...describe(item),
      sync_state: "pending_create",
      synced_at: 0,
      content_cached: true,
      accessed_at: ts,
    };
    await store.batch([
      [acctMetaKey(cfg.library, item.id), JSON.stringify(meta)],
      [acctBodyKey(cfg.library, item.id), JSON.stringify(item)],
      [acctOpKey(cfg.library, item.id), JSON.stringify({ op: "create", state: "pending", attempts: 0, at: 0 })],
    ]);
    if (!cfg.paused) uploads.kick();
  }

  async function readItemUnified(id) {
    const localItem = await store.get("item:" + id, "json");
    if (localItem) return { ...localItem, origin: "local", sync_state: "local" };
    const cfg = await uploads.config();
    if (!cfg) return null;
    const meta = await store.get(acctMetaKey(cfg.library, id), "json");
    if (!meta) return null;
    const cached = await store.get(acctBodyKey(cfg.library, id), "json");
    if (cached) {
      await store.put(acctMetaKey(cfg.library, id), JSON.stringify({ ...meta, accessed_at: now(), content_cached: true }));
      return {
        ...cached,
        title: meta.title || cached.title,
        group_id: meta.group_id || cached.group_id || "default",
        status: meta.status || cached.status || "pending",
        archive: meta.archive ?? cached.archive ?? null,
        origin: "account",
        sync_state: meta.sync_state || "synced",
      };
    }
    // 按需从云端拉取正文并缓存（油猴端自动触发 20 条 LRU）
    const fetched = await uploads.fetchBodyOnDemand(cfg, id);
    return { ...fetched, origin: "account", sync_state: meta.sync_state || "synced" };
  }

  async function updateItemUnified(item) {
    const localExists = await store.get("item:" + item.id);
    if (localExists !== null) {
      await persistLocal(item);
      return;
    }
    const cfg = await uploads.config();
    if (!cfg) {
      await persistLocal(item);
      return;
    }
    const prev = await store.get(acctMetaKey(cfg.library, item.id), "json");
    if (!prev) {
      await persistAccountNew(cfg, item);
      return;
    }
    const ts = now();
    const isPendingCreate = prev.sync_state === "pending_create";
    const nextMeta = {
      ...prev,
      ...describe(item),
      updated_at: Math.max(prev.updated_at || 0, item.updated_at || ts),
      group_updated_at: Math.max(prev.group_updated_at || 0, item.group_updated_at || 0),
      summarized_at: Math.max(prev.summarized_at || 0, item.summarized_at || 0),
      sync_state: isPendingCreate ? "pending_create" : "pending_patch",
      content_cached: true,
      accessed_at: ts,
    };
    const entries = [
      [acctMetaKey(cfg.library, item.id), JSON.stringify(nextMeta)],
      [acctBodyKey(cfg.library, item.id), JSON.stringify(item)],
    ];
    if (!isPendingCreate) {
      entries.push([acctOpKey(cfg.library, item.id), JSON.stringify({ op: "patch", state: "pending", attempts: 0, at: 0 })]);
    }
    await store.batch(entries);
    if (!cfg.paused) uploads.kick();
  }

  async function deleteItemUnified(id) {
    const localExists = await store.get("item:" + id);
    if (localExists !== null) {
      await store.batch([["item:" + id, null], ["meta:" + id, null]]);
      return true;
    }
    const cfg = await uploads.config();
    if (!cfg) return false;
    const meta = await store.get(acctMetaKey(cfg.library, id), "json");
    if (!meta) return false;
    if (meta.sync_state === "pending_create") {
      // 尚未送达云端的离线新条目，直接本地移除即可
      await store.batch([
        [acctMetaKey(cfg.library, id), null],
        [acctBodyKey(cfg.library, id), null],
        [acctOpKey(cfg.library, id), null],
      ]);
      return true;
    }
    await store.batch([
      [acctMetaKey(cfg.library, id), null],
      [acctBodyKey(cfg.library, id), null],
      [acctOpKey(cfg.library, id), JSON.stringify({ op: "delete", state: "pending", attempts: 0, at: 0, deleted_at: now() })],
    ]);
    if (!cfg.paused) uploads.kick();
    return true;
  }

  // 供 extension/local-service.js 的 AI 路由（/api/summarize, /api/chat, /api/settings, /api/status）透明读写条目
  const kv = {
    ...store,
    metadata: localMetadata,
    async get(key, type) {
      if (key.startsWith("item:")) {
        const it = await readItemUnified(key.slice(5));
        if (!it) return null;
        return type === "json" ? it : JSON.stringify(it);
      }
      return store.get(key, type);
    },
    async put(key, value) {
      if (key.startsWith("item:")) return updateItemUnified(JSON.parse(value));
      return store.put(key, value);
    },
    async delete(key) {
      if (key.startsWith("item:")) { await deleteItemUnified(key.slice(5)); return; }
      return store.delete(key);
    },
  };

  async function info(recount = false) {
    const rows = await localIndex(recount);
    const syncState = await uploads.state(rows);
    const byKind = {};
    let totalBytes = 0;
    for (const row of rows) {
      const k = row.kind || "other";
      const data = byKind[k] ??= { count: 0, bytes: 0 };
      data.count++;
      data.bytes += row.bytes;
      totalBytes += row.bytes + jsonSize(row);
    }
    totalBytes += jsonSize(await getGroups(store));

    const cfg = await uploads.config();
    if (cfg) {
      const acctMetas = await uploads.listAccountMetas(cfg.library);
      for (const m of acctMetas) {
        const inferred = !m.has_content ? "link"
          : m.type === "web" ? "web"
          : m.type === "bilibili" && /评论/.test(m.title || "") ? "comments"
          : m.type === "bilibili" && /字幕/.test(m.title || "") ? "subtitle"
          : "other";
        const k = kinds.includes(m.kind) ? m.kind : inferred;
        const data = byKind[k] ??= { count: 0, bytes: 0 };
        data.count++;
        const sz = m.content_cached ? (m.bytes || 0) : jsonSize(m);
        data.bytes += sz;
        totalBytes += sz;
      }
    }

    const result = {
      ...syncState,
      count: rows.length + syncState.accountCount,
      bytes: totalBytes,
      byKind,
    };
    if (options.gm && result.bytes >= 5_000_000) {
      result.warning = "油猴本地存储较多，可能影响页面加载。建议导出备份或连接云端账号。";
    }
    return result;
  }

  async function backupPlan() {
    const rows = await localIndex();
    const groups = await getGroups(store);
    return backupVolumes(rows, groups);
  }

  async function backup({ ids, part, parts } = {}) {
    const groups = await getGroups(store);
    const selected = ids ?? await listItems(store);
    if (!Array.isArray(selected) || selected.some((id) => !/^[0-9a-f]{32}$/i.test(id))) {
      throw new Error("无效备份范围");
    }
    const items = await mapLimit(selected, 8, (id) => store.get("item:" + id, "json"));
    if (items.some((it) => !it)) throw new Error("备份期间资料已变动，请重试。");
    const data = { format: "webbin-local", version: 1, items, groups, ...(parts > 1 ? { part, parts } : {}) };
    if (jsonSize(data) > MAX_BYTES) throw new Error("单卷超过 40 MiB，请先单独导出超大资料。");
    return data;
  }

  async function api(method, path, body = {}, opts = {}) {
    const url = new URL(path, "https://webbin.local");
    const p = url.pathname;
    const params = url.searchParams;
    const cfg = await uploads.config();
    if (p === "/api/settings" && method === "GET" && (!cfg?.endpoint || !cfg?.token)) {
      return { api_base: "", model: "", api_key_masked: "", configured: false };
    }

    // ---- 保存：未连云端入「仅本机」，已连云端直接入「当前账号」并自动同步 ----
    if (p === "/api/save" && method === "POST") {
      const kindRes = parseKind(body.kind);
      if (!kindRes.ok) throw new LibraryError(kindRes.error);
      const urlStr = String(body.url || "").trim();
      if (!/^https?:\/\//.test(urlStr)) throw new LibraryError("url 不合法");

      const { groups } = await mergedGroups(cfg);
      let gid = "default";
      if (body.group_id && body.group_id !== "default" && groups.some((g) => g.id === body.group_id)) {
        gid = body.group_id;
      }
      const ts = now();
      const item = {
        id: newId(),
        ...(kindRes.value ? { kind: kindRes.value } : {}),
        url: urlStr,
        title: String(body.title || urlStr).slice(0, 500),
        site: String(body.site || new URL(urlStr).hostname),
        type: body.type === "bilibili" ? "bilibili" : "web",
        content: String(body.content || ""),
        group_id: gid,
        created_at: ts,
        updated_at: ts,
        group_updated_at: ts,
        summary: "",
        summarized_at: 0,
        status: "pending",
        archive: null,
      };
      if (cfg) {
        await persistAccountNew(cfg, item);
        return { ...item, origin: "account", sync_state: "pending_create" };
      }
      await persistLocal(item);
      return { ...item, origin: "local", sync_state: "local" };
    }

    // ---- 列表：合并「当前账号」与「仅本机」，同名分组自然融合 ----
    if (p === "/api/items" && method === "GET") {
      if (cfg && params.get("sync") === "1") {
        try { await uploads.pull(); } catch { /* 离线降级继续显示本地缓存 */ }
      }
      const full = params.get("full") === "1";
      const { groups, localToUnified } = await mergedGroups(cfg);
      const validGroupIds = new Set(groups.map((g) => g.id));
      const normGroup = (gid, isLocal) => {
        const mapped = isLocal ? (localToUnified.get(gid) || gid) : gid;
        return mapped && mapped !== "default" && validGroupIds.has(mapped) ? mapped : "default";
      };

      const seen = new Set();
      const items = [];

      if (cfg) {
        const acctMetas = await uploads.listAccountMetas(cfg.library);
        if (full) {
          const fullRows = await mapLimit(acctMetas, 6, async (m) => {
            try {
              const it = await readItemUnified(m.id);
              return it ? { ...it, group_id: normGroup(it.group_id, false) } : null;
            } catch {
              return { ...m, content: "", group_id: normGroup(m.group_id, false), origin: "account" };
            }
          });
          for (const it of fullRows) {
            if (!it) continue;
            seen.add(it.id);
            items.push(it);
          }
        } else {
          for (const m of acctMetas) {
            seen.add(m.id);
            items.push({
              ...m,
              group_id: normGroup(m.group_id, false),
              origin: "account",
              sync_state: m.sync_state || "synced",
            });
          }
        }
      }

      const localRows = await localIndex();
      if (full) {
        const fullLocals = await mapLimit(localRows, 8, async (m) => {
          if (seen.has(m.id)) return null;
          const it = await store.get("item:" + m.id, "json");
          return it ? { ...it, group_id: normGroup(it.group_id, true), origin: "local", sync_state: "local" } : null;
        });
        for (const it of fullLocals) if (it) items.push(it);
      } else {
        for (const m of localRows) {
          if (seen.has(m.id)) continue;
          items.push({
            ...m,
            group_id: normGroup(m.group_id, true),
            origin: "local",
            sync_state: "local",
          });
        }
      }

      items.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
      return { items, connected: !!cfg };
    }

    // ---- 单条读取 / 删除 ----
    const mItem = p.match(/^\/api\/item\/([a-f0-9]+)$/);
    if (mItem) {
      const id = mItem[1];
      if (method === "GET") {
        const it = await readItemUnified(id);
        if (!it) throw new LibraryError("条目不存在", 404);
        return it;
      }
      if (method === "DELETE") {
        const removed = await deleteItemUnified(id);
        if (!removed) throw new LibraryError("条目不存在", 404);
        return { ok: true };
      }
    }

    // ---- 分组列表与管理 ----
    if (p === "/api/groups" && method === "GET") {
      const { groups } = await mergedGroups(cfg);
      return { groups: [{ id: "default", name: "默认", builtin: true }, ...groups] };
    }
    if (p === "/api/groups" && method === "POST") {
      if (!cfg) return collection(store, method, p, body, params);
      const localGroups = await getGroups(store);
      const isLocalOnly = body.id && localGroups.some((g) => g.id === body.id)
        && !((await store.get(acctGroupsKey(cfg.library), "json")) || []).some((g) => g.id === body.id);
      if (isLocalOnly && (body.action === "rename" || body.action === "delete")) {
        return collection(store, method, p, body, params);
      }
      const res = await uploads.call(cfg, "/api/groups", body);
      try { await uploads.pull(); } catch { /* 刷新分组缓存 */ }
      return res;
    }

    // ---- 批量移动资料到分组 ----
    if (p === "/api/group/assign" && method === "POST") {
      const ids = Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === "string") : [];
      if (!ids.length || ids.length > 200) throw new LibraryError("ids 不合法(1~200 条)");
      const { groups, localGroups } = await mergedGroups(cfg);
      const targetGroup = body.group_id === "default" ? null : groups.find((g) => g.id === body.group_id);
      if (body.group_id !== "default" && !targetGroup) throw new LibraryError("目标分组不存在");
      let ok = 0, fail = 0;
      const ts = now();
      for (const id of ids) {
        const localItem = await store.get("item:" + id, "json");
        if (localItem) {
          let localGid = "default";
          if (targetGroup) {
            const match = localGroups.find((g) => g.id === targetGroup.id || g.name === targetGroup.name);
            if (match) localGid = match.id;
            else {
              localGid = targetGroup.id;
              localGroups.push({ id: targetGroup.id, name: targetGroup.name });
              await store.put("groups", JSON.stringify(localGroups));
            }
          }
          localItem.group_id = localGid;
          localItem.group_updated_at = ts;
          localItem.updated_at = Math.max(localItem.updated_at || 0, ts);
          await persistLocal(localItem);
          ok++;
          continue;
        }
        if (cfg) {
          const meta = await store.get(acctMetaKey(cfg.library, id), "json");
          if (meta) {
            const nextGid = targetGroup ? targetGroup.id : "default";
            const isPendingCreate = meta.sync_state === "pending_create";
            const nextMeta = {
              ...meta,
              group_id: nextGid,
              group_updated_at: ts,
              updated_at: Math.max(meta.updated_at || 0, ts),
              sync_state: isPendingCreate ? "pending_create" : "pending_patch",
            };
            const entries = [[acctMetaKey(cfg.library, id), JSON.stringify(nextMeta)]];
            const cachedBody = await store.get(acctBodyKey(cfg.library, id), "json");
            if (cachedBody) {
              entries.push([acctBodyKey(cfg.library, id), JSON.stringify({ ...cachedBody, group_id: nextGid, group_updated_at: ts, updated_at: nextMeta.updated_at })]);
            }
            if (!isPendingCreate) {
              entries.push([acctOpKey(cfg.library, id), JSON.stringify({ op: "patch", state: "pending", attempts: 0, at: 0 })]);
            }
            await store.batch(entries);
            ok++;
            continue;
          }
        }
        fail++;
      }
      if (cfg && ok && !cfg.paused) uploads.kick();
      return { ok, fail };
    }

    // ---- 知识库检索元数据（合并账号 + 本机） ----
    if (p === "/api/kb/metadata" && method === "GET") {
      const { items: all } = await api("GET", "/api/items", {});
      const sorted = [...all].sort((a, b) => a.id.localeCompare(b.id));
      const offset = Math.max(0, parseInt(params.get("cursor") || "0", 10) || 0);
      const limit = Math.min(40, Math.max(1, parseInt(params.get("limit") || "25", 10) || 25));
      const page = sorted.slice(offset, offset + limit).map((it) => ({
        id: it.id,
        title: it.title,
        url: it.url,
        site: it.site,
        type: it.type,
        group_id: it.group_id || "default",
        created_at: it.created_at,
        has_content: !!it.has_content,
        summary: String(it.summary || "").slice(0, 2000),
      }));
      const next = offset + page.length;
      return { total: sorted.length, items: page, next_cursor: next < sorted.length ? String(next) : null };
    }

    if (["/api/settings", "/api/models", "/api/chat", "/api/summarize"].includes(p)) {
      if (!cfg?.endpoint || !cfg?.token) {
        throw new Error("请先在「设置 → 存储与同步」连接 Cloudflare 账号后使用云端 AI 功能。");
      }
      if (p === "/api/summarize" && method === "POST") {
        const id = body?.id;
        const acctMeta = id ? await store.get(acctMetaKey(cfg.library, id), "json") : null;
        if (!acctMeta) {
          const localExists = id && await store.get("item:" + id);
          if (localExists) throw new Error("仅本机收藏需要先移入云端账号后才能使用云端 AI 总结。");
          throw new Error("条目不存在");
        }
        const pendingOp = await store.get(acctOpKey(cfg.library, id), "json");
        if (pendingOp?.op === "create") {
          throw new Error("该条收藏正在同步到云端，请稍后再试。");
        }
      }
      const res = await transport(
        cfg.endpoint,
        cfg.token,
        p,
        method === "POST" ? (body || {}) : undefined,
        { method, timeout: opts?.timeout || 120000, onAbort: opts?.onAbort },
      );
      const data = res?.data && typeof res.data === "object" ? res.data : {};
      if (res.status >= 400 || data.error) {
        const err = data.error;
        const msg = typeof err === "string"
          ? err
          : (err && (err.message || err.code)) || `HTTP ${res.status}`;
        throw new Error(String(msg).slice(0, 300));
      }
      if (p === "/api/summarize" && method === "POST" && body?.id && typeof data.summary === "string") {
        const id = body.id;
        const meta = await store.get(acctMetaKey(cfg.library, id), "json");
        if (meta) {
          const ts = now();
          const nextMeta = { ...meta, summary: data.summary, summarized_at: ts, updated_at: Math.max(meta.updated_at || 0, ts) };
          const entries = [[acctMetaKey(cfg.library, id), JSON.stringify(nextMeta)]];
          const cachedBody = await store.get(acctBodyKey(cfg.library, id), "json");
          if (cachedBody) {
            entries.push([acctBodyKey(cfg.library, id), JSON.stringify({ ...cachedBody, summary: data.summary, summarized_at: ts, updated_at: nextMeta.updated_at })]);
          }
          await store.batch(entries);
        }
      }
      return data;
    }

    throw new Error("不支持的接口：" + p);
  }

  return {
    kv,
    api,
    uploads,
    info,
    backupPlan,
    backup,
    restore: (data) => store.importLibrary(data),
    action: (name, payload) => (name === "recount" ? info(true) : uploads.control(name, payload)),
  };
}

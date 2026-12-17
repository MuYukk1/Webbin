import { getGroups, mapLimit, newId } from "./collection.js";
import { jsonSize } from "./backup.js";

const BATCH_SIZE = 8;
const SCAN_SIZE = 32;
const BATCH_GAP = 2000;
const GRACE_MS = 90_000;
const GM_BODY_LRU_LIMIT = 20;
const CONFIG = "sync:config";
const ACCT_PREFIX = "acct:";
const LEGACY_PREFIXES = ["upload:", "receipt:", "migration:", "upload-hold:"];
const VALID_ID = /^[a-f0-9]{32}$/;
const asJson = JSON.stringify;

export const acctMetaKey = (lib, id) => `${ACCT_PREFIX}${lib}:meta:${id}`;
export const acctBodyKey = (lib, id) => `${ACCT_PREFIX}${lib}:body:${id}`;
export const acctOpKey = (lib, id) => `${ACCT_PREFIX}${lib}:op:${id}`;
export const acctGroupsKey = (lib) => `${ACCT_PREFIX}${lib}:groups`;
const acctHoldKey = (lib) => `${ACCT_PREFIX}${lib}:hold`;

function destination(input) {
  const url = new URL(input.trim());
  const testHost = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(testHost && url.protocol === "http:")) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("请填写 HTTPS Worker 根地址，不能包含口令、路径或查询参数。");
  }
  return url.origin;
}

export async function listAllKeys(store, prefix) {
  const out = [];
  let cursor;
  do {
    const page = await store.list({ prefix, cursor, limit: 500 });
    out.push(...page.keys.map((k) => k.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

function summarizeLocal(item) {
  const { id, url, title, site, type, created_at, group_id, status, archive } = item;
  const kind = item.kind || (!item.content ? "link" : type === "web" ? "web" : "other");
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

export function createUploads(store, transport, { schedule = setTimeout, now = Date.now, gm = false } = {}) {
  const config = () => store.get(CONFIG, "json");
  let running = false, rerun = false, lastError = "", scheduledAt = Infinity;
  let pulling = null;
  const read = (key) => store.get(key, "json");
  const save = (key, value) => store.put(key, asJson(value));

  async function call(cfg, path, body) {
    const { status, data, retryAfter } = await transport(cfg.endpoint, cfg.token, path, body);
    if (status < 200 || status >= 300 || !data || data.error) {
      const hint = {
        401: "口令无效，请重新连接",
        403: "无权同步",
        404: "请升级 Worker 后再连接",
        409: "资料库或条目冲突，请核对云端",
        410: "云端条目已删除",
        413: "条目超过上传限制",
        429: "请求过多，请稍后再试",
      };
      const err = new Error(hint[status] || "Worker 请求失败（" + status + "）");
      err.status = status;
      err.data = data;
      if (status === 429 || (status === 503 && retryAfter)) {
        const raw = String(retryAfter || "").trim();
        const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now();
        err.retryMs = Number.isFinite(ms) && ms > 0 ? Math.max(1000, ms) : 30000;
      }
      err.permanent = status > 0 && status < 500 && ![408, 429].includes(status);
      err.pause = [401, 403, 404].includes(status);
      throw err;
    }
    return data;
  }

  async function ensureLocalGroup(groupName) {
    if (!groupName || groupName === "默认") return "default";
    const groups = await getGroups(store);
    const existing = groups.find((g) => g.name === groupName);
    if (existing) return existing.id;
    if (groups.length >= 50) return "default";
    const id = newId();
    groups.push({ id, name: groupName });
    await store.put("groups", asJson(groups));
    return id;
  }

  // 把某个账号空间里尚未成功上传的离线新收藏转存回「仅本机」，确保绝不丢数据
  async function rescueUnsyncedFromAccount(lib) {
    const prefix = `${ACCT_PREFIX}${lib}:meta:`;
    const metaKeys = await listAllKeys(store, prefix);
    const acctGroups = (await read(acctGroupsKey(lib))) || [];
    let rescued = 0;
    for (const key of metaKeys) {
      const meta = await read(key);
      if (!meta || meta.sync_state !== "pending_create") continue;
      const body = await read(acctBodyKey(lib, meta.id));
      if (!body) continue;
      if (await store.get("item:" + meta.id) !== null) continue;
      const groupName = meta.local_group_name
        || acctGroups.find((g) => g.id === body.group_id)?.name
        || "";
      const localGid = await ensureLocalGroup(groupName);
      const localItem = { ...body, group_id: localGid };
      await store.batch([
        ["meta:" + localItem.id, asJson(summarizeLocal(localItem))],
        ["item:" + localItem.id, asJson(localItem)],
      ]);
      rescued++;
    }
    return rescued;
  }

  async function deleteKeys(keys) {
    for (let i = 0; i < keys.length; i += 64) {
      await store.batch(keys.slice(i, i + 64).map((k) => [k, null]));
    }
  }

  async function cleanLegacyKeys() {
    for (const prefix of LEGACY_PREFIXES) {
      const keys = await listAllKeys(store, prefix);
      if (keys.length) await deleteKeys(keys);
    }
  }

  // 切换账号（A→B）或连接就绪后，回收所有非当前活跃账号的孤儿缓存
  async function gcOrphanAccounts(activeLib) {
    const allAcctKeys = await listAllKeys(store, ACCT_PREFIX);
    const orphanLibs = new Set();
    for (const k of allAcctKeys) {
      const rest = k.slice(ACCT_PREFIX.length);
      const sep = rest.indexOf(":");
      if (sep <= 0) continue;
      const lib = rest.slice(0, sep);
      if (lib !== activeLib) orphanLibs.add(lib);
    }
    let rescued = 0;
    for (const lib of orphanLibs) {
      rescued += await rescueUnsyncedFromAccount(lib);
      const keys = allAcctKeys.filter((k) => k.startsWith(`${ACCT_PREFIX}${lib}:`));
      await deleteKeys(keys);
    }
    await cleanLegacyKeys();
    return { orphanLibs: orphanLibs.size, rescued };
  }

  // 显式断开连接：先将全部账号空间内未上传的离线新收藏转存回本机，再清空所有 acct:* 缓存
  async function wipeAllAccountCaches({ keepUnsynced = true } = {}) {
    const allAcctKeys = await listAllKeys(store, ACCT_PREFIX);
    const libs = new Set();
    for (const k of allAcctKeys) {
      const rest = k.slice(ACCT_PREFIX.length);
      const sep = rest.indexOf(":");
      if (sep > 0) libs.add(rest.slice(0, sep));
    }
    let rescued = 0;
    if (keepUnsynced) {
      for (const lib of libs) rescued += await rescueUnsyncedFromAccount(lib);
    }
    if (allAcctKeys.length) await deleteKeys(allAcctKeys);
    await cleanLegacyKeys();
    return { rescued, cleared: allAcctKeys.length };
  }

  // 油猴 GM 端：对已同步账号正文做 LRU 限流（最多保留 20 条最近查看的正文）
  async function evictGmBodyLru(lib) {
    if (!gm) return;
    const bodyKeys = await listAllKeys(store, `${ACCT_PREFIX}${lib}:body:`);
    if (bodyKeys.length <= GM_BODY_LRU_LIMIT) return;
    const candidates = [];
    for (const bKey of bodyKeys) {
      const id = bKey.slice(`${ACCT_PREFIX}${lib}:body:`.length);
      const meta = await read(acctMetaKey(lib, id));
      if (!meta) { await store.delete(bKey); continue; }
      // 未同步的离线新建或待补丁正文绝不淘汰
      if (meta.sync_state !== "synced") continue;
      candidates.push({ id, bKey, meta, at: meta.accessed_at || meta.synced_at || 0 });
    }
    if (candidates.length <= GM_BODY_LRU_LIMIT) return;
    candidates.sort((a, b) => a.at - b.at);
    const drop = candidates.slice(0, candidates.length - GM_BODY_LRU_LIMIT);
    const entries = [];
    for (const entry of drop) {
      entries.push([entry.bKey, null]);
      entries.push([acctMetaKey(lib, entry.id), asJson({ ...entry.meta, content_cached: false })]);
    }
    if (entries.length) await store.batch(entries);
  }

  async function pull() {
    if (pulling) return pulling;
    pulling = (async () => {
      const cfg = await config();
      if (!cfg) return { synced: false };
      let data;
      try {
        data = await call(cfg, `/api/sync/snapshot?library_id=${cfg.library}`);
      } catch (error) {
        if (error.status === 404) return { synced: false, unsupported: true };
        lastError = error.message;
        if (error.pause) {
          const cur = await config();
          if (cur?.session === cfg.session) await save(CONFIG, { ...cur, paused: true });
        }
        throw error;
      }
      // 防止拉取期间用户已断开或切换账号
      const active = await config();
      if (!active || active.session !== cfg.session || data.library_id !== cfg.library) {
        return { synced: false };
      }

      const cloudGroups = Array.isArray(data.groups) ? data.groups : [];
      await save(acctGroupsKey(cfg.library), cloudGroups);

      const cloudItems = Array.isArray(data.items) ? data.items : [];
      const cloudMap = new Map(cloudItems.map((it) => [it.id, it]));
      const tombMap = new Map((Array.isArray(data.deleted) ? data.deleted : []).map((d) => [d.id, Number(d.deleted_at) || 0]));

      const metaPrefix = `${ACCT_PREFIX}${cfg.library}:meta:`;
      const existingMetaKeys = await listAllKeys(store, metaPrefix);
      const localMetas = new Map();
      await mapLimit(existingMetaKeys, 12, async (key) => {
        const meta = await read(key);
        if (meta && meta.id) localMetas.set(meta.id, meta);
      });

      const opPrefix = `${ACCT_PREFIX}${cfg.library}:op:`;
      const existingOpKeys = await listAllKeys(store, opPrefix);
      const ops = new Map();
      await mapLimit(existingOpKeys, 12, async (key) => {
        const job = await read(key);
        if (job) ops.set(key.slice(opPrefix.length), job);
      });

      const ts = now();
      const writes = [];

      // 1) 合并云端条目到本地账号缓存（按字段 LWW）
      for (const remote of cloudItems) {
        if (!VALID_ID.test(remote.id)) continue;
        const job = ops.get(remote.id);
        if (job?.op === "delete") continue; // 本地删除在途，不被旧快照复活
        const prev = localMetas.get(remote.id);
        if (!prev) {
          const nextMeta = {
            ...remote,
            bytes: jsonSize(remote),
            sync_state: "synced",
            synced_at: ts,
            content_cached: false,
            accessed_at: 0,
          };
          writes.push([acctMetaKey(cfg.library, remote.id), asJson(nextMeta)]);
          continue;
        }
        if (prev.sync_state === "pending_create") {
          // 云端已存在同 ID 条目，保留待传队列去确认去重或冲突
          continue;
        }
        const prevGroupAt = prev.group_updated_at || prev.updated_at || prev.created_at || 0;
        const remGroupAt = remote.group_updated_at || remote.updated_at || remote.created_at || 0;
        const useRemoteGroup = remGroupAt >= prevGroupAt;

        const prevSumAt = prev.summarized_at || 0;
        const remSumAt = remote.summarized_at || 0;
        const useRemoteSummary = remote.has_summary && (!prev.has_summary || remSumAt >= prevSumAt);

        const prevUpd = prev.updated_at || prev.created_at || 0;
        const remUpd = remote.updated_at || remote.created_at || 0;
        const useRemoteMeta = remUpd >= prevUpd;

        const merged = {
          ...prev,
          url: remote.url || prev.url,
          site: remote.site || prev.site,
          type: remote.type || prev.type,
          ...(remote.kind !== undefined ? { kind: remote.kind } : {}),
          title: useRemoteMeta ? remote.title : prev.title,
          status: useRemoteMeta ? remote.status : prev.status,
          archive: useRemoteMeta ? remote.archive : prev.archive,
          group_id: useRemoteGroup ? remote.group_id : prev.group_id,
          group_updated_at: Math.max(prevGroupAt, remGroupAt),
          has_content: remote.has_content || prev.has_content,
          has_summary: useRemoteSummary ? true : prev.has_summary,
          summary: useRemoteSummary ? (remote.summary || prev.summary) : prev.summary,
          summarized_at: useRemoteSummary ? remSumAt : prevSumAt,
          updated_at: Math.max(prevUpd, remUpd),
          sync_state: prev.sync_state === "pending_patch" ? "pending_patch" : "synced",
          synced_at: ts,
        };
        writes.push([acctMetaKey(cfg.library, remote.id), asJson(merged)]);
        if (prev.content_cached) {
          const cachedBody = await read(acctBodyKey(cfg.library, remote.id));
          if (cachedBody) {
            writes.push([acctBodyKey(cfg.library, remote.id), asJson({
              ...cachedBody,
              title: merged.title,
              group_id: merged.group_id,
              group_updated_at: merged.group_updated_at,
              status: merged.status,
              archive: merged.archive,
              updated_at: merged.updated_at,
              ...(useRemoteSummary && remote.summary && !cachedBody.summary ? { summary: remote.summary, summarized_at: merged.summarized_at } : {}),
            })]);
          }
        }
      }

      // 2) 应用删除墓碑 & 过期墓碑宽限期清理
      for (const [id, prev] of localMetas.entries()) {
        if (tombMap.has(id)) {
          const delAt = tombMap.get(id);
          if (prev.sync_state === "pending_create" && (prev.created_at || 0) > delAt) continue;
          if (prev.sync_state === "pending_patch") {
            // 极端冲突：本地离线改了但云端删了 → 保留一份到「仅本机」防丢
            const body = await read(acctBodyKey(cfg.library, id));
            if (body && await store.get("item:" + id) === null) {
              const gName = cloudGroups.find((g) => g.id === body.group_id)?.name || "";
              const localGid = await ensureLocalGroup(gName);
              const rescued = { ...body, group_id: localGid };
              writes.push(["meta:" + id, asJson(summarizeLocal(rescued))], ["item:" + id, asJson(rescued)]);
            }
          }
          writes.push([acctMetaKey(cfg.library, id), null], [acctBodyKey(cfg.library, id), null], [acctOpKey(cfg.library, id), null]);
          continue;
        }
        // 没有墓碑但也不在云端列表：仅对已同步且超过 90 秒宽限期的条目清理（防 CF KV 最终一致性误删）
        if (!cloudMap.has(id) && prev.sync_state === "synced" && (ts - (prev.synced_at || 0)) > GRACE_MS) {
          writes.push([acctMetaKey(cfg.library, id), null], [acctBodyKey(cfg.library, id), null]);
        }
      }

      if (writes.length) {
        for (let i = 0; i < writes.length; i += 64) {
          await store.batch(writes.slice(i, i + 64));
        }
      }
      const latest = await config();
      if (latest?.session === cfg.session) {
        await save(CONFIG, { ...latest, last_sync_at: ts });
      }
      lastError = "";
      return { synced: true, items: cloudItems.length, deleted: tombMap.size };
    })().finally(() => { pulling = null; });
    return pulling;
  }

  async function connect({ endpoint, token }) {
    if (typeof token !== "string" || !token.trim()) throw new Error("请输入 Worker 口令");
    const next = {
      endpoint: destination(endpoint),
      token: token.trim(),
      paused: false,
      session: newId(),
      last_sync_at: 0,
    };
    const info = await call(next, "/api/sync/info");
    if (info.version !== 1 || !VALID_ID.test(info.library_id)) {
      throw new Error("请先升级 Worker 以支持账号同步。");
    }
    next.library = info.library_id;
    await save(CONFIG, next);
    lastError = "";
    // 自动回收所有非当前活跃账号的孤儿缓存（并保护性转存未同步离线新收藏）
    await gcOrphanAccounts(next.library);
    // 连接成功后立即拉取一次账号快照（不支持 snapshot 的旧 Worker 静默兼容）
    try { await pull(); } catch { /* 离线或旧 Worker 不阻断连接 */ }
    kick();
  }

  async function fetchBodyOnDemand(cfg, id) {
    const data = await call(cfg, "/api/item/" + id);
    const active = await config();
    if (!active || active.session !== cfg.session) return data;
    const prev = await read(acctMetaKey(cfg.library, id));
    const ts = now();
    const entries = [[acctBodyKey(cfg.library, id), asJson(data)]];
    if (prev) {
      entries.push([acctMetaKey(cfg.library, id), asJson({
        ...prev,
        bytes: jsonSize(data),
        has_content: !!data.content,
        has_summary: !!data.summary,
        summary: data.summary ? String(data.summary).slice(0, 320) : prev.summary,
        summarized_at: data.summarized_at || prev.summarized_at || 0,
        content_cached: true,
        accessed_at: ts,
      })]);
    }
    await store.batch(entries);
    await evictGmBodyLru(cfg.library);
    return data;
  }

  async function listAccountMetas(lib) {
    const prefix = `${ACCT_PREFIX}${lib}:meta:`;
    const keys = await listAllKeys(store, prefix);
    const rows = await mapLimit(keys, 12, (k) => read(k));
    return rows.filter(Boolean);
  }

  async function state(localRows) {
    const cfg = await config();
    const localIds = localRows.map((r) => r.id);
    const localBytes = localRows.reduce((sum, r) => sum + (r.bytes || 0), 0);
    const result = {
      connected: !!cfg,
      endpoint: cfg?.endpoint || "",
      library: cfg?.library || "",
      paused: !!cfg?.paused,
      running,
      session: cfg?.session || "",
      lastSyncAt: cfg?.last_sync_at || 0,
      lastError,
      localCount: localRows.length,
      localBytes,
      localIds,
      accountCount: 0,
      accountCachedCount: 0,
      accountBytes: 0,
      pending: 0,
      pendingCreate: 0,
      pendingPatch: 0,
      pendingDelete: 0,
      pendingBytes: 0,
      unsyncedCount: 0,
      failed: 0,
      failures: [],
      pendingIds: [],
      waitMs: 0,
      batchSize: BATCH_SIZE,
    };
    if (!cfg) return result;

    result.waitMs = Math.max(0, (await read(acctHoldKey(cfg.library)))?.until - now()) || 0;
    const acctMetas = await listAccountMetas(cfg.library);
    const metaById = new Map(acctMetas.map((m) => [m.id, m]));
    result.accountCount = acctMetas.length;
    for (const m of acctMetas) {
      if (m.content_cached) {
        result.accountCachedCount++;
        result.accountBytes += m.bytes || 0;
      } else {
        result.accountBytes += jsonSize(m);
      }
      if (m.sync_state === "pending_create") result.unsyncedCount++;
    }

    const opPrefix = `${ACCT_PREFIX}${cfg.library}:op:`;
    const opKeys = await listAllKeys(store, opPrefix);
    await mapLimit(opKeys, 12, async (key) => {
      const job = await read(key);
      if (!job) return;
      const id = key.slice(opPrefix.length);
      const meta = metaById.get(id);
      result.pending++;
      result.pendingIds.push(id);
      if (job.op === "create") {
        result.pendingCreate++;
        result.pendingBytes += meta?.bytes || 0;
      } else if (job.op === "patch") {
        result.pendingPatch++;
      } else if (job.op === "delete") {
        result.pendingDelete++;
      }
      if (job.state === "failed") {
        result.failed++;
        if (result.failures.length < 5) {
          result.failures.push({ title: meta?.title || id.slice(0, 8), reason: job.error || "同步失败" });
        }
      }
      if (job.error && !result.lastError) result.lastError = job.error;
    });
    return result;
  }

  // 把指定（或全部）「仅本机」条目移入当前云端账号
  async function moveLocalToAccount(cfg, ids) {
    const localGroups = await getGroups(store);
    const groupNameById = new Map(localGroups.map((g) => [g.id, g.name]));
    const targetIds = Array.isArray(ids) && ids.length
      ? [...new Set(ids.filter((id) => typeof id === "string" && VALID_ID.test(id)))]
      : (await listAllKeys(store, "item:")).map((k) => k.slice(5));
    let moved = 0;
    const ts = now();
    for (const id of targetIds) {
      const item = await read("item:" + id);
      if (!item) continue;
      const gName = groupNameById.get(item.group_id) || "";
      const acctMeta = {
        ...summarizeLocal(item),
        local_group_name: gName,
        sync_state: "pending_create",
        synced_at: 0,
        content_cached: true,
        accessed_at: ts,
      };
      await store.batch([
        [acctMetaKey(cfg.library, id), asJson(acctMeta)],
        [acctBodyKey(cfg.library, id), asJson(item)],
        [acctOpKey(cfg.library, id), asJson({ op: "create", state: "pending", attempts: 0, at: 0 })],
        ["item:" + id, null],
        ["meta:" + id, null],
      ]);
      moved++;
    }
    if (moved && !cfg.paused) kick();
    return { moved };
  }

  async function control(name, payload = {}) {
    if (name === "configure") return connect(payload);
    const cfg = await config();
    if (!cfg) throw new Error("请先连接 Worker");
    if (payload?.session && payload.session !== cfg.session) throw new Error("已更换连接，请刷新后确认。");

    if (name === "disconnect") {
      const res = await wipeAllAccountCaches({ keepUnsynced: payload.keepUnsynced !== false });
      await store.delete(CONFIG);
      lastError = "";
      return res;
    }
    if (name === "sync") {
      if (!cfg.paused) kick();
      return pull();
    }
    if (name === "moveToAccount") {
      return moveLocalToAccount(cfg, payload?.ids);
    }
    if (name === "pause" || name === "resume") {
      cfg.paused = name === "pause";
      await save(CONFIG, cfg);
      if (!cfg.paused) kick();
      return;
    }
    if (name === "retry") {
      const opPrefix = `${ACCT_PREFIX}${cfg.library}:op:`;
      const opKeys = await listAllKeys(store, opPrefix);
      for (const key of opKeys) {
        const job = await read(key);
        if (job?.state === "failed") {
          await save(key, { ...job, state: "pending", attempts: 0, at: 0, error: "" });
        }
      }
      lastError = "";
      if (cfg.paused) {
        cfg.paused = false;
        await save(CONFIG, cfg);
      }
      kick();
      return;
    }
    throw new Error("未知同步操作");
  }

  let scan;
  async function drain() {
    if (running) { rerun = true; return; }
    running = true;
    let nextAt = Infinity;
    try {
      const cfg = await config();
      if (!cfg || cfg.paused) return;
      const prefix = `${ACCT_PREFIX}${cfg.library}:op:`;
      const held = (await read(acctHoldKey(cfg.library)))?.until;
      if (held > now()) { nextAt = held; return; }
      const cursor = scan?.session === cfg.session ? scan.cursor : undefined;
      if (cursor) nextAt = scan.retryAt;
      scan = null;
      let sent = 0;
      const page = await store.list({ prefix, cursor, limit: SCAN_SIZE });
      const acctGroups = (await read(acctGroupsKey(cfg.library))) || [];

      for (const { name: key } of page.keys) {
        const job = await read(key);
        if (!job || job.state !== "pending") continue;
        if (job.at > now()) { nextAt = Math.min(nextAt, job.at); continue; }
        const id = key.slice(prefix.length);

        const active = await config();
        if (cfg.session !== active?.session || active.paused) return;
        const otherHold = (await read(acctHoldKey(cfg.library)))?.until;
        if (otherHold > now()) { nextAt = otherHold; return; }

        sent++;
        try {
          if (job.op === "delete") {
            const data = await call(cfg, "/api/sync/delete", {
              library_id: cfg.library, id, deleted_at: job.deleted_at || now(),
            });
            if (!data.ok || data.library_id !== cfg.library || data.id !== id) {
              throw new Error("云端尚未确认删除");
            }
            await store.delete(key);
            lastError = "";
          } else if (job.op === "create") {
            const meta = await read(acctMetaKey(cfg.library, id));
            const item = await read(acctBodyKey(cfg.library, id));
            if (!meta || !item) { await store.delete(key); continue; }
            const groupName = meta.local_group_name
              || acctGroups.find((g) => g.id === item.group_id)?.name
              || "";
            const { url, title, site, type, content, created_at, kind, summary, summarized_at } = item;
            const data = await call(cfg, "/api/sync/items", {
              library_id: cfg.library,
              group_name: groupName,
              item: {
                id, url, title, site, type, content, created_at, kind, summary, summarized_at,
                group_id: groupName ? (item.group_id || "default") : "default",
              },
            });
            if (!data.ok || data.library_id !== cfg.library || data.id !== id) {
              throw new Error("云端尚未确认该条目");
            }
            const still = await config();
            if (still?.session !== cfg.session) return;
            const syncedAt = now();
            const nextMeta = {
              ...meta,
              group_id: data.group_id || meta.group_id || "default",
              sync_state: "synced",
              synced_at: syncedAt,
            };
            delete nextMeta.local_group_name;
            const nextBody = { ...item, group_id: nextMeta.group_id };
            await store.batch([
              [acctMetaKey(cfg.library, id), asJson(nextMeta)],
              [acctBodyKey(cfg.library, id), asJson(nextBody)],
              [key, null],
            ]);
            await evictGmBodyLru(cfg.library);
            lastError = "";
          } else if (job.op === "patch") {
            const meta = await read(acctMetaKey(cfg.library, id));
            if (!meta) { await store.delete(key); continue; }
            const body = await read(acctBodyKey(cfg.library, id));
            const groupName = acctGroups.find((g) => g.id === meta.group_id)?.name || "";
            const patchPayload = {
              library_id: cfg.library,
              id,
              title: meta.title,
              group_id: meta.group_id || "default",
              group_name: groupName,
              group_updated_at: meta.group_updated_at || meta.updated_at || now(),
              updated_at: meta.updated_at || now(),
              status: meta.status,
              archive: meta.archive,
            };
            if (body?.summary || meta.summary) {
              patchPayload.summary = body?.summary || meta.summary;
              patchPayload.summarized_at = body?.summarized_at || meta.summarized_at || now();
            }
            const data = await call(cfg, "/api/sync/patch", patchPayload);
            if (!data.ok || data.library_id !== cfg.library || data.id !== id) {
              throw new Error("云端尚未确认更新");
            }
            const still = await config();
            if (still?.session !== cfg.session) return;
            const syncedAt = now();
            await store.batch([
              [acctMetaKey(cfg.library, id), asJson({
                ...meta,
                ...(data.item || {}),
                bytes: meta.bytes,
                content_cached: meta.content_cached,
                accessed_at: meta.accessed_at,
                sync_state: "synced",
                synced_at: syncedAt,
              })],
              [key, null],
            ]);
            lastError = "";
          } else {
            await store.delete(key);
          }
        } catch (error) {
          // 410：云端已删除但本地离线改过 → 把离线改动保底转存到「仅本机」
          if (job.op === "patch" && error.status === 410) {
            const body = await read(acctBodyKey(cfg.library, id));
            if (body && await store.get("item:" + id) === null) {
              const gName = acctGroups.find((g) => g.id === body.group_id)?.name || "";
              const localGid = await ensureLocalGroup(gName);
              const rescued = { ...body, group_id: localGid };
              await store.batch([
                ["meta:" + id, asJson(summarizeLocal(rescued))],
                ["item:" + id, asJson(rescued)],
              ]);
            }
            await store.batch([
              [acctMetaKey(cfg.library, id), null],
              [acctBodyKey(cfg.library, id), null],
              [key, null],
            ]);
            continue;
          }
          if (!(await read(key))) continue;
          job.attempts++;
          job.error = lastError = error.message;
          if (error.permanent || job.attempts >= 4) job.state = "failed";
          else {
            job.at = now() + Math.max(1000 * 2 ** job.attempts, error.retryMs || 0);
            nextAt = Math.min(nextAt, job.at);
          }
          await save(key, job);
          if (error.retryMs) {
            const until = now() + Math.max(error.retryMs, 1000 * 2 ** job.attempts);
            await save(acctHoldKey(cfg.library), { until });
            nextAt = until;
            return;
          }
          if (error.pause) {
            const current = await config();
            if (current?.session === cfg.session) await save(CONFIG, { ...current, paused: true });
            return;
          }
        }
        if (sent >= BATCH_SIZE) {
          nextAt = now() + BATCH_GAP;
          await save(acctHoldKey(cfg.library), { until: nextAt });
          return;
        }
      }
      if (!page.list_complete && page.cursor) {
        scan = { session: cfg.session, cursor: page.cursor, retryAt: nextAt };
        nextAt = Math.min(nextAt, now() + 100);
      }
    } finally {
      running = false;
      if (rerun) { rerun = false; kick(); }
      else if (Number.isFinite(nextAt)) kick(Math.max(50, nextAt - now()));
    }
  }

  function kick(delay = 0) {
    if (!delay) scan = null;
    if (running && !delay) { rerun = true; return; }
    delay = Math.min(delay, 2147483647);
    const due = now() + delay;
    if (scheduledAt <= due) return;
    scheduledAt = due;
    schedule(() => {
      if (scheduledAt !== due) return;
      scheduledAt = Infinity;
      drain().catch((e) => { lastError = e.message; });
    }, delay);
  }

  return {
    config,
    call,
    pull,
    fetchBodyOnDemand,
    listAccountMetas,
    evictGmBodyLru,
    state,
    control,
    drain,
    kick,
    gcOrphanAccounts,
    wipeAllAccountCaches,
  };
}

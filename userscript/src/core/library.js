import { collection, getGroups, kinds, listItems, mapLimit } from "./collection.js";
import { backupVolumes, jsonSize, MAX_BYTES } from "./backup.js";
import { createUploads } from "./uploads.js";

function describe(item) {
  const {id,url,title,site,type,created_at,group_id,status,archive} = item;
  const kind = kinds.includes(item.kind) ? item.kind : (!item.content ? "link" : type === "web" ? "web" : "other");
  return {id,url,title,site,type,created_at,group_id,status,archive,kind,bytes:jsonSize(item),
    has_content:!!item.content,has_summary:!!item.summary};
}

// Shared local service. Only per-record metadata is read for lists and stats.
// The v0.9.5 database can be opened directly: old records are indexed lazily.
export function createLibrary(store, transport, options = {}) {
  const uploads = createUploads(store, transport, options);
  async function metadata(id, recount = false) {
    const key = "meta:" + id;
    const cached = !recount && await store.get(key, "json");
    if (cached) return cached;
    const item = await store.get("item:" + id, "json");
    if (!item) return null;
    const row = describe(item);
    await store.put(key, JSON.stringify(row));
    return row;
  }
  async function index(recount) {
    const rows = await mapLimit(await listItems(store), 12, id => metadata(id, recount));
    return rows.filter(Boolean);
  }

  async function persist(item, isNew) {
    const cfg = isNew && await uploads.config();
    const entries = [["meta:" + item.id, JSON.stringify(describe(item))]];
    if (cfg?.auto) entries.push(uploads.pending(cfg, item.id));
    entries.push(["item:" + item.id, JSON.stringify(item)]);
    await store.batch(entries);
    if (cfg?.auto && !cfg.paused) uploads.kick();
  }
  const kv = {
    ...store,
    metadata,
    insertItem: item => persist(item, true),
    put(key,value) {
      return key.startsWith("item:") ? persist(JSON.parse(value), false) : store.put(key,value);
    },
    async delete(key) {
      if (!key.startsWith("item:")) return store.delete(key);
      const id = key.slice(5);
      const entries = [[key,null],["meta:" + id,null]];
      const cfg = await uploads.config();
      if (cfg) entries.push(...uploads.deleteEntries(cfg,id));
      await store.batch(entries);
    },
  };

  async function info(recount = false) {
    const rows = await index(recount);
    const result = {count:rows.length,bytes:0,byKind:{},...await uploads.state(rows)};
    for (const row of rows) {
      const data = result.byKind[row.kind] ??= {count:0,bytes:0};
      data.count++;
      data.bytes += row.bytes;
      result.bytes += row.bytes + jsonSize(row);
    }
    result.bytes += jsonSize(await getGroups(store));
    if (options.gm && result.bytes >= 5_000_000) {
      result.warning = "油猴资料较多，可能影响页面加载。建议定期导出备份或配置云端上传。";
    }
    return result;
  }
  async function backupPlan() {
    const rows = await index();
    const groups = await getGroups(store);
    return backupVolumes(rows, groups);
  }
  async function backup({ids,part,parts} = {}) {
    const groups = await getGroups(store);
    const selected = ids ?? await listItems(store);
    if (!Array.isArray(selected) || selected.some(id => !/^[0-9a-f]{32}$/i.test(id))) throw new Error("无效备份范围");
    const items = await mapLimit(selected, 8, id => store.get("item:" + id, "json"));
    if (items.some(it => !it)) throw new Error("备份期间资料已变动，请重试。");
    const data = {format:"webbin-local",version:1,items,groups,...(parts > 1 ? {part,parts} : {})};
    if (jsonSize(data) > MAX_BYTES) throw new Error("单卷超过 40 MiB，请先单独导出超大资料。");
    return data;
  }

  async function api(method, path, body) {
    const url = new URL(path, "https://webbin.local");
    if (url.pathname === "/api/settings" && method === "GET") return {};
    const result = await collection(kv, method, url.pathname, body, url.searchParams);
    if (result === undefined) throw new Error("本地脚本未配置 AI 服务，请使用扩展的 AI 设置或原云端模式。");
    return result;
  }

  return {kv, api, uploads, info, backupPlan, backup, restore:backup => store.importLibrary(backup),
    action:(name,payload) => name === "recount" ? info(true) : uploads.control(name,payload)};
}

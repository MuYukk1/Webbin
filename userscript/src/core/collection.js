// Shared by the Worker, the extension service and the GM adapter. Callers handle
// authentication / HTTP; this module only sees a KV interface and plain data.
export const kinds = ["web", "subtitle", "comments", "link", "other"];

export function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
}

// 自定义分组列表(KV key "groups" → [{id,name}]);默认组 id 固定 "default",不入列表、不可删改
export async function getGroups(KV) {
  const g = await KV.get("groups", "json");
  return Array.isArray(g) ? g : [];
}

function itemGroupId(it) {
  return (it && it.group_id) || "default";
}

// 读侧归一化:分组被删除后,条目里残留的失效 group_id 按默认组解释(避免批量重写)
export function groupResolver(KV) {
  return getGroups(KV).then((groups) => {
    const valid = new Set(groups.map((g) => g.id));
    return (it) => {
      const g = itemGroupId(it);
      return g === "default" || valid.has(g) ? g : "default";
    };
  });
}

export async function listItems(KV) {
  const out = [];
  let cursor;
  do {
    const page = await KV.list({ prefix: "item:", cursor });
    out.push(...page.keys.map((k) => k.name.slice(5)));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

export async function mapLimit(values, limit, fn) {
  const out = new Array(values.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= values.length) return;
      out[index] = await fn(values[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

const SYNC_MAX_KIND = 32;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
export function parseKind(raw) {
  if (raw == null || raw === "") return { ok: true, value: undefined };
  if (typeof raw !== "string") return { ok: false, error: "kind 不合法" };
  const kind = raw.trim();
  if (!kind) return { ok: true, value: undefined };
  if (kind.length > SYNC_MAX_KIND || CONTROL_CHARS_RE.test(kind)) {
    return { ok: false, error: "kind 不合法(最多 32 字符)" };
  }
  return { ok: true, value: kind };
}

export class LibraryError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function bad(message, status) { throw new LibraryError(message, status); }

export async function collection(KV, method, path, body, params) {
  // ---- 保存 ----
  if (path === "/api/save" && method === "POST") {
    const kindRes = parseKind(body.kind);
    if (!kindRes.ok) return bad(kindRes.error);
    const urlStr = String(body.url || "").trim();
    if (!/^https?:\/\//.test(urlStr)) return bad("url 不合法");
    // 可选 group_id:给非默认值时校验存在性,旧客户端不传则入默认组
    let gid = "default";
    if (body.group_id && body.group_id !== "default") {
      const groups = await getGroups(KV);
      if (groups.some((g) => g.id === body.group_id)) gid = body.group_id;
    }
    const item = {
      id: newId(),
      ...(kindRes.value ? { kind:kindRes.value } : {}),
      url: urlStr,
      title: String(body.title || urlStr).slice(0, 500),
      site: String(body.site || new URL(urlStr).hostname),
      type: body.type === "bilibili" ? "bilibili" : "web",
      content: String(body.content || ""),
      group_id: gid,
      created_at: Date.now(),
      summary: "",
      summarized_at: 0,
      status: "pending",
      archive: null,
    };
    if (KV.insertItem) await KV.insertItem(item);
    else await KV.put("item:" + item.id, JSON.stringify(item));
    // 返回完整条目:客户端本地合并进列表,规避 KV 最终一致性(最长约60s)带来的显示延迟
    return item;
  }

  // ---- 列表 ----
  if (path === "/api/items" && method === "GET") {
    const ids = await listItems(KV);
    const resolveGroup = await groupResolver(KV);
    const full = params.get("full") === "1";
    const rows = await mapLimit(ids, 16, async (id) => {
      if (!full && KV.metadata) {
        const row = await KV.metadata(id);
        return row ? { ...row, group_id: resolveGroup(row) } : null;
      }
      const it = await KV.get("item:" + id, "json");
      if (!it) return null;
      return full ? it : {
        id: it.id,
        url: it.url,
        title: it.title,
        site: it.site,
        type: it.type,
        ...(it.kind !== undefined ? {kind:it.kind} : {}),
        group_id: resolveGroup(it),
        created_at: it.created_at,
        has_summary: !!it.summary,
        summary: it.summary ? String(it.summary).slice(0, 320) : "",
        has_content: !!it.content,
        status: it.status,
        archive: it.archive,
      };
    });
    const items = rows.filter(Boolean);
    items.sort((a, b) => b.created_at - a.created_at);
    return { items };
  }

  // ---- 单条 ----
  const mItem = path.match(/^\/api\/item\/([a-f0-9]+)$/);
  if (mItem) {
    const it = await KV.get("item:" + mItem[1], "json");
    if (!it) return bad("条目不存在", 404);
    if (method === "GET") return it;
    if (method === "DELETE") {
      await KV.delete("item:" + mItem[1]);
      return { ok: true };
    }
  }

  // ---- 分组管理 ----
  if (path === "/api/groups" && method === "GET") {
    return { groups: [{ id: "default", name: "默认", builtin: true }, ...await getGroups(KV)] };
  }
  if (path === "/api/groups" && method === "POST") {
    const groups = await getGroups(KV);
    const name = String(body.name || "").trim().slice(0, 50);
    if (body.action === "create") {
      if (!name) return bad("分组名不能为空");
      if (name === "默认") return bad("不能使用保留名「默认」");
      if (groups.length >= 50) return bad("分组数量已达上限(50)");
      if (groups.some((g) => g.name === name)) return bad("分组名已存在");
      groups.push({ id: newId(), name });
      await KV.put("groups", JSON.stringify(groups));
      return { ok: true };
    }
    if (body.action === "rename") {
      const g = groups.find((x) => x.id === body.id);
      if (!g) return bad("分组不存在");
      if (!name || name === "默认" || (name !== g.name && groups.some((x) => x.name === name)))
        return bad("分组名不可用");
      g.name = name;
      await KV.put("groups", JSON.stringify(groups));
      return { ok: true };
    }
    if (body.action === "delete") {
      // 资料保留原 group_id,读取时按默认组解释,避免批量重写
      const next = groups.filter((x) => x.id !== body.id);
      if (next.length === groups.length) return bad("分组不存在");
      await KV.put("groups", JSON.stringify(next));
      return { ok: true };
    }
    return bad("未知操作");
  }

  // 批量移动资料到分组(旧条目缺 group_id 视为默认组,此处显式写入)
  if (path === "/api/group/assign" && method === "POST") {
    const ids = Array.isArray(body.ids) ? body.ids.filter((x) => typeof x === "string") : [];
    if (!ids.length || ids.length > 200) return bad("ids 不合法(1~200 条)");
    const groups = await getGroups(KV);
    const gid = body.group_id === "default" ? "default" : (groups.find((g) => g.id === body.group_id) || {}).id;
    if (!gid) return bad("目标分组不存在");
    let ok = 0, fail = 0;
    for (const id of ids) {
      const it = await KV.get("item:" + id, "json");
      if (!it) { fail++; continue; }
      const ts = Date.now();
      it.group_id = gid;
      it.group_updated_at = ts;
      it.updated_at = Math.max(it.updated_at || 0, ts);
      await KV.put("item:" + id, JSON.stringify(it));
      ok++;
    }
    return { ok, fail };
  }

  // ---- 知识库检索元数据(有界分页;子请求受 Worker 限额约束,单页 ≤40 条) ----
  if (path === "/api/kb/metadata" && method === "GET") {
    const ids = (await listItems(KV)).sort(); // 按稳定 id 排序保证分页一致,客户端拿 created_at 自行排序
    const resolveGroup = await groupResolver(KV);
    const offset = Math.max(0, parseInt(params.get("cursor") || "0", 10) || 0);
    const limit = Math.min(40, Math.max(1, parseInt(params.get("limit") || "25", 10) || 25));
    const page = ids.slice(offset, offset + limit);
    const items = [];
    for (const id of page) {
      const it = await KV.get("item:" + id, "json");
      if (!it) continue;
      items.push({
        id: it.id,
        title: it.title,
        url: it.url,
        site: it.site,
        type: it.type,
        group_id: resolveGroup(it),
        created_at: it.created_at,
        has_content: !!it.content,
        summary: String(it.summary || "").slice(0, 2000),
      });
    }
    const next = offset + page.length;
    return { total: ids.length, items, next_cursor: next < ids.length ? String(next) : null };
  }
  return undefined;
}

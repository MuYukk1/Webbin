export function createCloudFallback(getConfig, fetchImpl = globalThis.fetch) {
  async function request(path) {
    const cfg = getConfig()?.cloudFallback;
    if (!cfg?.enabled || !cfg.endpoint || !cfg.token) {
      const err = new Error("浏览器扩展未连接，且未开启关浏览器云端只读兜底。请打开浏览器或先在扩展设置页开启 MCP 桥接。");
      err.code = "EXTENSION_OFFLINE";
      throw err;
    }
    const resp = await fetchImpl(cfg.endpoint + path, {
      method: "GET",
      headers: { "x-token": cfg.token, "content-type": "application/json" },
      signal: AbortSignal.timeout(30000),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.error) {
      throw new Error("云端兜底请求失败：" + (data.error?.message || data.error || `HTTP ${resp.status}`));
    }
    return data;
  }

  return {
    async listGroups() {
      const { groups = [] } = await request("/api/groups");
      return { groups, source: "cloud_fallback" };
    },
    async searchSaved({ query = "", group_id = "all", kind = "all", limit = 20, offset = 0 } = {}) {
      const { items = [] } = await request("/api/items");
      const q = String(query || "").trim().toLowerCase();
      const filtered = items.filter((it) => {
        if (group_id && group_id !== "all" && (it.group_id || "default") !== group_id) return false;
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
      const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
      const safeOffset = Math.max(0, Number(offset) || 0);
      const page = filtered.slice(safeOffset, safeOffset + safeLimit).map((it) => ({
        id: it.id,
        title: it.title,
        url: it.url,
        site: it.site,
        type: it.type,
        kind: it.kind || "",
        group_id: it.group_id || "default",
        created_at: it.created_at,
        has_content: Boolean(it.has_content ?? it.content),
        summary: String(it.summary || "").slice(0, 320),
      }));
      return {
        total: filtered.length,
        offset: safeOffset,
        items: page,
        has_more: safeOffset + page.length < filtered.length,
        source: "cloud_fallback",
      };
    },
    async readSaved({ id, cursor = 0, max_chars = 8000 } = {}) {
      if (!id || !/^[a-f0-9]{32}$/.test(String(id))) throw new Error("请提供有效的 32 位条目 ID。");
      const item = await request("/api/item/" + id);
      const content = String(item.content || "");
      const start = Math.max(0, Number(cursor) || 0);
      const size = Math.min(20000, Math.max(500, Number(max_chars) || 8000));
      const chunk = content.slice(start, start + size);
      const next = start + chunk.length;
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
        content_chunk: chunk,
        cursor: start,
        next_cursor: next < content.length ? next : null,
        total_chars: content.length,
        has_more: next < content.length,
        source: "cloud_fallback",
      };
    },
  };
}

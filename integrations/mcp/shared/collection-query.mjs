export function inferItemKind(it) {
  if (!it || typeof it !== "object") return "other";
  if (it.kind) return String(it.kind);
  if (it.type === "web") return "web";
  const title = String(it.title || "");
  if (/评论/.test(title)) return "comments";
  if (/字幕/.test(title)) return "subtitle";
  return "other";
}

export function sliceItemContent(text, cursor = 0, maxChars = 8000, { minChars = 500, maxLimit = 20000 } = {}) {
  const full = String(text || "");
  const start = Math.max(0, Number(cursor) || 0);
  const size = Math.min(maxLimit, Math.max(minChars, Number(maxChars) || 8000));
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

export function searchCollectionItems(items, { query = "", group_id = "all", kind = "all", limit = 20, offset = 0, source = "extension" } = {}) {
  const list = Array.isArray(items) ? items : [];
  const q = String(query || "").trim().toLowerCase();
  const filtered = list.filter((it) => {
    if (group_id && group_id !== "all" && (it.group_id || "default") !== group_id) return false;
    if (kind && kind !== "all" && inferItemKind(it) !== kind) return false;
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
    source,
  };
}

export function formatReadItemResult(item, { cursor = 0, max_chars = 8000, source = "extension" } = {}) {
  const sliced = sliceItemContent(item?.content || "", cursor, max_chars, { minChars: 500, maxLimit: 20000 });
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
    ...sliced,
    source,
  };
}

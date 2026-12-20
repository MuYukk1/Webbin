import { formatReadItemResult, searchCollectionItems } from "./shared/collection-query.mjs";

export function createCloudFallback(getConfig, fetchImpl = globalThis.fetch) {
  async function request(path, signal) {
    const cfg = getConfig()?.cloudFallback;
    if (!cfg?.enabled || !cfg.endpoint || !cfg.token) {
      const err = new Error("浏览器扩展未连接，且未开启关浏览器云端只读兜底。请打开浏览器并在 Webbin 扩展「设置 → 桌面 MCP 桥接」中保持配对开启。");
      err.code = "EXTENSION_OFFLINE";
      throw err;
    }
    const timeout = AbortSignal.timeout(30000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const resp = await fetchImpl(cfg.endpoint + path, {
      method: "GET",
      headers: { "x-token": cfg.token, "content-type": "application/json" },
      signal: combined,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.error) {
      throw new Error("云端兜底请求失败：" + (data.error?.message || data.error || `HTTP ${resp.status}`));
    }
    return data;
  }

  return {
    async listGroups(signal) {
      const { groups = [] } = await request("/api/groups", signal);
      return { groups, source: "cloud_fallback" };
    },
    async searchSaved(params = {}, signal) {
      const { items = [] } = await request("/api/items", signal);
      return searchCollectionItems(items, { ...params, source: "cloud_fallback" });
    },
    async readSaved({ id, cursor = 0, max_chars = 8000 } = {}, signal) {
      if (!id || !/^[a-f0-9]{32}$/.test(String(id))) throw new Error("请提供有效的 32 位条目 ID。");
      const item = await request("/api/item/" + id, signal);
      return formatReadItemResult(item, { cursor, max_chars, source: "cloud_fallback" });
    },
  };
}

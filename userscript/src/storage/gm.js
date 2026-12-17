import { validateBackup, cleanItem, mapGroups } from "../core/backup.js";
import { getGroups } from "../core/collection.js";

const NS = "webbin.v1.";

// One key per record. Enumerate only on a library operation. No saved list on boot.
export function createGMStore(gm) {
  const store = {
    async get(key, type) {
      const raw = gm.get(NS + key, null);
      return raw != null && type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key, value) {
      gm.set(NS + key, value);
      if (gm.get(NS + key, null) !== value) throw new Error("本地写入未确认，请检查油猴存储空间并导出备份。");
    },
    async delete(key) { gm.remove(NS + key); },
    async batch(entries) {
      // GM lacks transactions. Write the item last so unfinished indexes cannot
      // be mistaken for saves. A failed write is rolled back best-effort.
      const previous = entries.map(([key]) => [key, gm.get(NS + key, null)]);
      try {
        for (const [key, value] of entries) {
          if (value === null) await store.delete(key);
          else await store.put(key, value);
        }
      } catch (error) {
        for (const [key, value] of previous.reverse()) {
          try { value == null ? gm.remove(NS + key) : gm.set(NS + key, value); } catch {}
        }
        throw error;
      }
    },
    async list({prefix, cursor, limit}) {
      const keys = gm.keys().filter(k => k.startsWith(NS + prefix) && (!cursor || k > NS + cursor));
      if (limit) keys.sort();
      const page = limit ? keys.slice(0, limit) : keys;
      const complete = page.length === keys.length;
      return {keys:page.map(k => ({name:k.slice(NS.length)})), list_complete:complete,
        cursor:complete ? "" : page[page.length - 1].slice(NS.length)};
    },
    async importLibrary(backup) {
      validateBackup(backup);
      const {groups, ids, groupsAdded} = mapGroups(await getGroups(store), backup.groups);
      await store.put("groups", JSON.stringify(groups));
      let itemsAdded = 0, itemsSkipped = 0;
      for (const item of backup.items) {
        const key = "item:" + item.id;
        if (await store.get(key) !== null) { itemsSkipped++; continue; }
        await store.put(key, JSON.stringify(cleanItem(item, ids)));
        itemsAdded++;
      }
      return {itemsAdded, itemsSkipped, groupsAdded};
    },
  };
  return store;
}

export function requestGM(endpoint, token, path, body, opts = {}) {
  let handle = null;
  let aborted = false;
  const p = new Promise((resolve, reject) => {
    const method = opts.method || (body !== undefined ? "POST" : "GET");
    handle = GM_xmlhttpRequest({
      method, url: endpoint + path,
      headers: {"content-type":"application/json","x-token":token},
      anonymous: true, redirect: "error", timeout: opts.timeout || 30000,
      data: body !== undefined ? JSON.stringify(body) : undefined,
      onload(r) {
        if (r.finalUrl && new URL(r.finalUrl).origin !== endpoint) return reject(new Error("上传地址发生跳转"));
        let data;
        try { data = JSON.parse(r.responseText); } catch { data = {}; }
        const retryAfter = /^retry-after:\s*([^\r\n]+)/im.exec(r.responseHeaders || "")?.[1];
        resolve({status:r.status, data, retryAfter});
      },
      onabort: () => reject(new Error("已取消")),
      ontimeout: () => reject(new Error("连接超时")),
      onerror: () => reject(new Error("无法连接 Worker")),
    });
    if (aborted) try { handle?.abort?.(); } catch {}
  });
  p.abort = () => { aborted = true; try { handle?.abort?.(); } catch {} };
  if (opts.onAbort) opts.onAbort(p.abort);
  return p;
}

import { cleanItem, mapGroups, validateBackup } from "../../userscript/src/core/backup.js";

const GROUPS = "groups";
const ITEM_PREFIX = "item:";
function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function createLocalStore({ indexedDB = globalThis.indexedDB, databaseName = "webbin-local" } = {}) {
  let database;
  function open() {
    if (!database) {
      const request = indexedDB.open(databaseName, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("records");
      database = requestResult(request).catch((error) => { database = undefined; throw error; });
    }
    return database;
  }

  async function transaction(mode, run) {
    const tx = (await open()).transaction("records", mode);
    const completion = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error("本地数据库事务已取消"));
    });
    try {
      const value = await run(tx.objectStore("records"));
      await completion;
      return value;
    } catch (error) {
      try { tx.abort(); } catch { /* transaction already finished */ }
      await completion.catch(() => {});
      throw error;
    }
  }

  return {
    async get(key, type) {
      const value = await transaction("readonly", (store) => requestResult(store.get(key)));
      if (value === undefined) return null;
      return type === "json" ? JSON.parse(value) : value;
    },
    put(key, value) {
      return transaction("readwrite", (store) => requestResult(store.put(value, key)));
    },
    batch(entries) {
      return transaction("readwrite", (store) => Promise.all(entries.map(([key, value]) =>
        requestResult(value === null ? store.delete(key) : store.put(value, key)))));
    },
    delete(key) {
      return transaction("readwrite", (store) => requestResult(store.delete(key)));
    },
    async list({ prefix = "", cursor, limit = 1000 } = {}) {
      const pageSize = Math.min(1000, Math.max(1, Number(limit) || 1000));
      const range = IDBKeyRange.lowerBound(cursor ?? prefix, cursor != null);
      const keys = (await transaction("readonly", (store) => requestResult(store.getAllKeys(range, pageSize + 1))))
        .filter((name) => name.startsWith(prefix));
      const list_complete = keys.length <= pageSize;
      return { keys: keys.slice(0, pageSize).map((name) => ({ name })), list_complete, cursor: list_complete ? "" : keys[pageSize - 1] };
    },
    exportLibrary() {
      return transaction("readonly", async (store) => {
        const groups = JSON.parse(await requestResult(store.get(GROUPS)) ?? "[]");
        const values = await requestResult(store.getAll(IDBKeyRange.bound(ITEM_PREFIX, ITEM_PREFIX + "\uffff")));
        return { format: "webbin-local", version: 1, items: values.map(JSON.parse), groups };
      });
    },
    importLibrary(backup) {
      validateBackup(backup);
      return transaction("readwrite", async (store) => {
        const previous = JSON.parse(await requestResult(store.get(GROUPS)) ?? "[]");
        const { groups, ids, groupsAdded } = mapGroups(previous, backup.groups);
        await requestResult(store.put(JSON.stringify(groups), GROUPS));
        let itemsAdded = 0;
        let itemsSkipped = 0;
        for (const item of backup.items) {
          const key = ITEM_PREFIX + item.id;
          if (await requestResult(store.getKey(key)) !== undefined) { itemsSkipped++; continue; }
          const next = cleanItem(item, ids);
          await requestResult(store.add(JSON.stringify(next), key));
          itemsAdded++;
        }
        return { itemsAdded, groupsAdded, itemsSkipped };
      });
    },
  };
}

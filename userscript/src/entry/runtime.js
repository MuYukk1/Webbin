import { createLibrary } from "../core/library.js";
import { createGMStore, requestGM } from "../storage/gm.js";
export { createStoragePanel } from "../ui/storage-panel.js";
export { createBiliCapture } from "../capture/bilibili.js";
export { default as localCss } from "../ui/local.css";

export function openScriptLibrary() {
  const store = createGMStore({
    get: (key, fallback) => GM_getValue(key, fallback),
    set: (key, value) => GM_setValue(key, value),
    remove: key => GM_deleteValue(key),
    keys: () => GM_listValues(),
  });
  const lib = createLibrary(store, requestGM, {gm:true});
  let writes = Promise.resolve();
  function write(run) {
    const result = writes.then(run);
    writes = result.catch(() => {});
    return result;
  }

  let migratePromise = null;
  async function ensureLegacyMigrated() {
    if (GM_getValue("legacy_worker_migrated_v1", false)) return;
    const existing = await store.get("cfg:sync", "json");
    if (existing?.endpoint && existing?.token) {
      GM_setValue("legacy_worker_migrated_v1", true);
      return;
    }
    const rawWorker = String(GM_getValue("worker", "") || "").trim().replace(/\/+$/, "");
    const rawToken = String(GM_getValue("token", "") || "").trim();
    if (!rawWorker || !rawToken) {
      GM_setValue("legacy_worker_migrated_v1", true);
      return;
    }
    let origin = "";
    try {
      const target = new URL(/^https?:\/\//i.test(rawWorker) ? rawWorker : "https://" + rawWorker);
      origin = target.origin;
    } catch {
      GM_setValue("legacy_worker_migrated_v1", true);
      return;
    }
    if (!migratePromise) {
      migratePromise = lib.action("configure", { endpoint: origin, token: rawToken })
        .then(() => { GM_setValue("legacy_worker_migrated_v1", true); })
        .catch(() => { /* 离线或旧版 Worker 暂未升级时不阻塞面板，保留原配置待下次重试 */ })
        .finally(() => { migratePromise = null; });
    }
    await migratePromise;
  }

  return {
    ...lib,
    resume: () => ensureLegacyMigrated().then(() => lib.uploads.kick()),
    info: (recount) => ensureLegacyMigrated().then(() => lib.info(recount)),
    api(method, path, data, opts = {}) {
      let abortFn = null;
      const runOpts = { ...opts, onAbort: (fn) => { abortFn = fn; } };
      const isDirectRemote = path === "/api/chat" || path === "/api/models" || path === "/api/settings";
      const run = () => lib.api(method, path, data, runOpts);
      const p = ensureLegacyMigrated().then(() => {
        if (isDirectRemote || method === "GET") return writes.then(run);
        return write(run);
      });
      p.abort = () => abortFn?.();
      return p;
    },
    restore: backup => ensureLegacyMigrated().then(() => write(() => lib.restore(backup))),
    async action(name, payload) {
      if (name === "configure") {
        if (payload?.endpoint && payload?.token) {
          const res = await lib.action(name, payload);
          GM_setValue("legacy_worker_migrated_v1", true);
          return res;
        }
        const {endpoint:previous} = await lib.info();
        const legacyWorker = String(GM_getValue("worker", "") || "").trim();
        const endpoint = window.prompt("输入自己的 Webbin Worker 根地址（HTTPS）", previous || legacyWorker || "https://");
        if (!endpoint?.trim()) return;
        const target = new URL(endpoint.trim());
        if (target.protocol !== "https:" || target.username || target.password || target.pathname !== "/" || target.search || target.hash)
          throw new Error("请输入 HTTPS Worker 根地址");
        const token = window.prompt("仅向 " + target.origin + " 验证口令。连接后新收藏将自动同步到此账号。");
        if (!token?.trim()) return;
        const res = await lib.action(name, {endpoint:target.origin,token});
        GM_setValue("legacy_worker_migrated_v1", true);
        return res;
      }
      if (name === "disconnect") {
        GM_setValue("legacy_worker_migrated_v1", true);
        try { GM_deleteValue("worker"); GM_deleteValue("token"); } catch {}
      }
      return lib.action(name,payload);
    },
  };
}

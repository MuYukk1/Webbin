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
  return {
    ...lib,
    resume: () => lib.uploads.kick(),
    api(method, path, data) {
      return method === "GET" ? writes.then(() => lib.api(method, path, data))
        : write(() => lib.api(method, path, data));
    },
    restore: backup => write(() => lib.restore(backup)),
    async action(name, payload) {
      if (name === "configure") {
        const {endpoint:previous} = await lib.info();
        const endpoint = window.prompt("输入自己的 Webbin Worker 根地址（HTTPS）", previous || "https://");
        if (!endpoint?.trim()) return;
        const target = new URL(endpoint.trim());
        if (target.protocol !== "https:" || target.username || target.password || target.pathname !== "/" || target.search || target.hash)
          throw new Error("请输入 HTTPS Worker 根地址");
        const token = window.prompt("仅向 " + target.origin + " 验证口令。连接后新收藏将自动同步到此账号。");
        if (!token?.trim()) return;
        return lib.action(name, {endpoint:target.origin,token});
      }
      return lib.action(name,payload);
    },
  };
}

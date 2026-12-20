import { Readability } from "@mozilla/readability";
import { localApi, localRequest } from "./client.js";
import panelCss from "../../userscript/src/ui/local.css";

const prefix = "webbin-local:";

export async function mountLocalUi(run) {
  const prefs = await chrome.storage.local.get(null);
  const host = document.createElement("div");
  host.style.display = "contents";
  host.setAttribute("data-wi-ui", "1");
  const root = host.attachShadow({ mode: "closed" });
  const appearance = new CSSStyleSheet();
  appearance.replaceSync(panelCss);
  root.adoptedStyleSheets = [appearance];
  // 阻止面板内输入的键盘/剪贴板事件冒泡到宿主网页（保护 Token / API Key / 配对码）
  for (const evt of ["keydown", "keyup", "keypress", "input", "paste"]) {
    root.addEventListener(evt, (e) => e.stopPropagation());
  }
  document.documentElement.append(host);
  const commands = new Map();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    for (const [key, change] of Object.entries(changes)) {
      if (!key.startsWith(prefix)) continue;
      if (change.newValue === undefined) delete prefs[key];
      else prefs[key] = change.newValue;
    }
  });
  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id === chrome.runtime.id && message?.type === "webbin-local/open") commands.get("打开收集箱")?.();
  });

  async function mcpCall(message) {
    const reply = await chrome.runtime.sendMessage(message);
    if (reply?.error) throw new Error(reply.error);
    return reply;
  }

  run({
    Readability,
    WEBBIN_LOCAL: {
      root, api: localApi,
      resume: () => localRequest({ type: "resume" }).catch(() => {}),
      info: () => localRequest({ type: "info" }),
      action(name, payload) {
        if (name === "configure" && (!payload?.endpoint || !payload?.token)) return this.openSettings("cloud");
        return localRequest({ type: "library", name, payload });
      },
      mcp: {
        status: () => mcpCall({ type: "webbin-local/mcp-status" }),
        save: (config) => mcpCall({ type: "webbin-local/mcp-save", config }),
        revoke: () => mcpCall({ type: "webbin-local/mcp-revoke" }),
      },
      backupPlan: () => localRequest({ type: "backup-plan" }),
      backup: (volume) => localRequest({ type: "backup", volume }),
      restore: (backup) => localRequest({ type: "restore", backup }),
      async openSettings(section) {
        const reply = await chrome.runtime.sendMessage({ type: "webbin-local/settings", section });
        if (!reply?.ok) throw new Error(reply?.error || "无法打开扩展设置。");
      },
    },
    GM_info: { script: { version: chrome.runtime.getManifest().version } },
    GM_getValue: (key, fallback) => Object.hasOwn(prefs, prefix + key) ? prefs[prefix + key] : fallback,
    GM_setValue(key, value) {
      prefs[prefix + key] = value;
      if (key !== "saved_items_cache_v1") chrome.storage.local.set({ [prefix + key]: value }).catch(console.error);
    },
    GM_deleteValue(key) {
      delete prefs[prefix + key];
      chrome.storage.local.remove(prefix + key).catch(console.error);
    },
    GM_registerMenuCommand: (label, command) => commands.set(label, command),
    GM_addStyle(css) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    },
    GM_xmlhttpRequest(options) {
      const task = localRequest({ type: "web", url: options.url, method: options.method }, options.timeout);
      task.then(options.onload, (error) => {
        if (error.message === "已取消") options.onabort?.();
        else if (error.message === "请求超时") options.ontimeout?.();
        else options.onerror?.(error);
      });
      return { abort: task.abort };
    },
  });
}

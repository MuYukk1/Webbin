const offscreenUrl = chrome.runtime.getURL("offscreen.html");
const MCP_STORAGE_KEY = "mcp_bridge_v2";
const DEFAULT_MCP_CONFIG = {
  enabled: false,
  port: 21891,
  deviceToken: "",
  cloudFallback: false,
  cloudSyncedToBridge: false,
  pendingRevoke: null,
};
let starting;

async function readMcpConfig() {
  const stored = await chrome.storage.local.get(MCP_STORAGE_KEY);
  const raw = stored?.[MCP_STORAGE_KEY];
  if (!raw || typeof raw !== "object") return { ...DEFAULT_MCP_CONFIG };
  return {
    enabled: raw.enabled === true,
    port: Number(raw.port) || 21891,
    deviceToken: String(raw.deviceToken || ""),
    cloudFallback: raw.cloudFallback === true,
    cloudSyncedToBridge: raw.cloudSyncedToBridge === true,
    pendingRevoke: raw.pendingRevoke && typeof raw.pendingRevoke === "object" ? raw.pendingRevoke : null,
  };
}

async function writeMcpConfig(cfg) {
  const clean = {
    enabled: cfg?.enabled === true,
    port: Number(cfg?.port) || 21891,
    deviceToken: String(cfg?.deviceToken || ""),
    cloudFallback: cfg?.cloudFallback === true,
    cloudSyncedToBridge: cfg?.cloudSyncedToBridge === true,
    pendingRevoke: cfg?.pendingRevoke && typeof cfg.pendingRevoke === "object" ? cfg.pendingRevoke : null,
  };
  await chrome.storage.local.set({ [MCP_STORAGE_KEY]: clean });
  return clean;
}

async function startService() {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [1],
    addRules: [{
      id: 1,
      action: { type: "modifyHeaders", requestHeaders: [{ header: "referer", operation: "set", value: "https://space.bilibili.com/" }] },
      condition: {
        initiatorDomains: [chrome.runtime.id],
        urlFilter: "|https://api.bilibili.com/x/space/wbi/arc/search?",
        resourceTypes: ["xmlhttprequest"],
      },
    }],
  });
  if (!(await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [offscreenUrl] })).length) {
    await chrome.offscreen.createDocument({
      url: "offscreen.html", reasons: ["WORKERS"],
      justification: "Run a local database and keep user-requested model responses active while the browser service worker sleeps.",
    });
  }
}

async function ensureService() {
  starting ??= startService().finally(() => { starting = undefined; });
  await starting;
}

async function sendToOffscreen(message) {
  await ensureService();
  let lastErr;
  for (let i = 0; i < 15; i++) {
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (err) {
      lastErr = err;
      if (!/receiving end|could not establish/i.test(String(err?.message || err))) throw err;
      await new Promise((r) => setTimeout(r, 80));
    }
  }
  throw lastErr || new Error("离屏服务未就绪");
}

async function handleMcpUi(message) {
  const prev = await readMcpConfig();

  if (message.type === "webbin-local/mcp-status") {
    const hasOffscreen = (await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [offscreenUrl] })).length > 0;
    if (!hasOffscreen && !prev.deviceToken && !prev.pendingRevoke?.deviceToken) {
      return {
        ok: true,
        status: {
          enabled: prev.enabled,
          port: prev.port,
          paired: false,
          cloudFallback: prev.cloudFallback,
          pendingRevoke: false,
          state: "disabled",
          error: "",
        },
      };
    }
    const reply = await sendToOffscreen({ type: "webbin-local/offscreen-mcp-status" }).catch(() => null);
    const live = reply?.status;
    return {
      ok: true,
      status: {
        enabled: prev.enabled,
        port: prev.port,
        paired: Boolean(prev.deviceToken),
        cloudFallback: prev.cloudFallback,
        pendingRevoke: Boolean(prev.pendingRevoke?.deviceToken),
        state: live?.state || (prev.pendingRevoke?.deviceToken ? "pending_revoke" : (prev.enabled && prev.deviceToken ? "disconnected" : "disabled")),
        error: live?.error || "",
      },
    };
  }

  if (message.type === "webbin-local/mcp-pair") {
    const payload = message.payload || {};
    const res = await sendToOffscreen({ type: "webbin-local/offscreen-mcp-pair", payload });
    if (res?.error) throw new Error(res.error);
    return res;
  }

  if (message.type === "webbin-local/mcp-save") {
    const nextIn = message.config || {};
    const port = nextIn.port !== undefined ? Number(nextIn.port) : (prev.port || 21891);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("端口号需在 1024 ~ 65535 之间");
    }
    const enabled = nextIn.enabled !== undefined ? nextIn.enabled === true : prev.enabled;
    const cloudFallback = nextIn.cloudFallback !== undefined ? nextIn.cloudFallback === true : prev.cloudFallback;
    const nextCfg = await writeMcpConfig({
      enabled,
      port,
      deviceToken: prev.deviceToken,
      cloudFallback,
      cloudSyncedToBridge: prev.cloudSyncedToBridge,
      pendingRevoke: prev.pendingRevoke,
    });
    if (!prev.deviceToken && !prev.pendingRevoke?.deviceToken) {
      const hasOffscreen = (await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [offscreenUrl] })).length > 0;
      if (hasOffscreen) {
        await sendToOffscreen({ type: "webbin-local/offscreen-mcp-apply", config: nextCfg }).catch(() => {});
      }
      return {
        ok: true,
        confirmed: true,
        status: {
          enabled: nextCfg.enabled,
          port: nextCfg.port,
          paired: false,
          cloudFallback: nextCfg.cloudFallback,
          pendingRevoke: false,
          state: "disabled",
          error: "",
        },
      };
    }
    const applied = await sendToOffscreen({ type: "webbin-local/offscreen-mcp-apply", config: nextCfg });
    if (applied?.error) throw new Error(applied.error);
    return applied;
  }

  if (message.type === "webbin-local/mcp-revoke") {
    const res = await sendToOffscreen({ type: "webbin-local/offscreen-mcp-revoke" });
    if (res?.error) throw new Error(res.error);
    return res;
  }

  throw new Error("未知 MCP 设置请求");
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;

  if (message?.type === "webbin-local/start") {
    ensureService().then(() => respond({ ok: true }), (error) => respond({ error: error.message }));
    return true;
  }

  const fromOffscreen = sender.url?.split("#")[0] === offscreenUrl;
  if (fromOffscreen && message?.type === "webbin-local/mcp-load-config") {
    readMcpConfig().then((config) => respond({ ok: true, config }), (error) => respond({ error: error.message }));
    return true;
  }
  if (fromOffscreen && message?.type === "webbin-local/mcp-persist") {
    writeMcpConfig(message.config)
      .then((config) => respond({ ok: true, config }), (error) => respond({ error: error.message }));
    return true;
  }

  const fromSettings = sender.url?.split("#")[0] === chrome.runtime.getURL("settings.html");
  const fromExtensionUi = fromSettings || Boolean(sender.tab);
  if (fromExtensionUi && ["webbin-local/mcp-status", "webbin-local/mcp-pair", "webbin-local/mcp-save", "webbin-local/mcp-revoke"].includes(message?.type)) {
    handleMcpUi(message).then(respond, (error) => respond({ error: error.message }));
    return true;
  }
});

chrome.action.onClicked.addListener(async (tab) => {
  if (tab.id === undefined) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: "webbin-local/open" });
  } catch {
    await chrome.tabs.create({ url: chrome.runtime.getURL("settings.html") });
  }
});

async function autoStartBridgeIfEnabled() {
  try {
    const cfg = await readMcpConfig();
    if ((cfg.enabled && cfg.deviceToken) || cfg.pendingRevoke?.deviceToken) {
      await ensureService();
    }
  } catch {}
}

chrome.runtime.onStartup.addListener(autoStartBridgeIfEnabled);
chrome.runtime.onInstalled.addListener(autoStartBridgeIfEnabled);

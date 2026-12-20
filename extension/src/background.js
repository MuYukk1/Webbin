const offscreenUrl = chrome.runtime.getURL("offscreen.html");
const MCP_STORAGE_KEY = "mcp_bridge_v1";
const DEFAULT_MCP_CONFIG = { enabled: false, port: 21891, pairToken: "", cloudFallback: false, pendingClearCloud: false, pendingRevoke: null };
let starting;

async function readMcpConfig() {
  const stored = await chrome.storage.local.get(MCP_STORAGE_KEY);
  const raw = stored?.[MCP_STORAGE_KEY];
  if (!raw || typeof raw !== "object") return { ...DEFAULT_MCP_CONFIG };
  return {
    enabled: raw.enabled === true,
    port: Number(raw.port) || 21891,
    pairToken: String(raw.pairToken || ""),
    cloudFallback: raw.cloudFallback === true,
    pendingClearCloud: raw.pendingClearCloud === true,
    pendingRevoke: raw.pendingRevoke && typeof raw.pendingRevoke === "object" ? raw.pendingRevoke : null,
  };
}

async function writeMcpConfig(cfg) {
  await chrome.storage.local.set({ [MCP_STORAGE_KEY]: cfg });
  return cfg;
}

async function startService() {
  // Only the extension's own Bilibili submission-list requests need this header.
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

async function handleSettingsMcp(message) {
  const prev = await readMcpConfig();

  if (message.type === "webbin-local/mcp-status") {
    const reply = await sendToOffscreen({ type: "webbin-local/offscreen-mcp-status" }).catch(() => null);
    const live = reply?.status;
    return {
      ok: true,
      status: live || {
        enabled: prev.enabled,
        port: prev.port,
        hasPairToken: Boolean(prev.pairToken),
        cloudFallback: prev.cloudFallback,
        pendingRevoke: Boolean(prev.pendingRevoke?.pairToken),
        state: prev.pendingRevoke?.pairToken ? "pending_revoke" : (prev.enabled ? "disconnected" : "disabled"),
        error: "",
      },
    };
  }

  if (message.type === "webbin-local/mcp-save") {
    const nextIn = message.config || {};
    const port = Number(nextIn.port) || 21891;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("端口号需在 1024 ~ 65535 之间");
    }
    const pairToken = nextIn.pairToken !== undefined && String(nextIn.pairToken).trim() !== ""
      ? String(nextIn.pairToken).trim()
      : prev.pairToken;
    const enabled = nextIn.enabled === true;
    if (enabled && pairToken.length < 16) {
      throw new Error("请粘贴本机 MCP 配对码（运行 node integrations/mcp/server.mjs --pair 获取）");
    }
    const cloudFallback = enabled && nextIn.cloudFallback === true;
    const nextCfg = {
      enabled,
      port,
      pairToken,
      cloudFallback,
      pendingClearCloud: cloudFallback ? false : prev.pendingClearCloud,
      pendingRevoke: enabled ? null : prev.pendingRevoke,
    };
    await writeMcpConfig(nextCfg);
    const applied = await sendToOffscreen({ type: "webbin-local/offscreen-mcp-apply", config: nextCfg });
    if (applied?.error) throw new Error(applied.error);
    if (applied?.pendingRevoke || applied?.pendingClearCloud !== nextCfg.pendingClearCloud) {
      await writeMcpConfig({
        ...nextCfg,
        pendingClearCloud: Boolean(applied?.pendingClearCloud),
        pendingRevoke: applied?.pendingRevoke || null,
      });
    }
    return { ok: true, confirmed: applied?.confirmed !== false, status: applied?.status };
  }

  if (message.type === "webbin-local/mcp-revoke") {
    const res = await sendToOffscreen({ type: "webbin-local/offscreen-mcp-revoke", prevConfig: prev });
    if (res?.error) throw new Error(res.error);
    const saved = {
      enabled: false,
      port: prev.port || 21891,
      pairToken: "",
      cloudFallback: false,
      pendingClearCloud: false,
      pendingRevoke: res?.pendingRevoke || null,
    };
    await writeMcpConfig(saved);
    return { ok: true, confirmed: res?.confirmed !== false, status: res?.status };
  }

  throw new Error("未知 MCP 设置请求");
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;

  if (message?.type === "webbin-local/start") {
    ensureService().then(() => respond({ ok: true }), (error) => respond({ error: error.message }));
    return true;
  }
  if (message?.type === "webbin-local/settings") {
    chrome.tabs.create({ url: chrome.runtime.getURL("settings.html") + (message.section === "cloud" ? "#cloud" : "") })
      .then(() => respond({ ok: true }), (error) => respond({ error: error.message }));
    return true;
  }

  // Offscreen -> Background persistence bridge
  const fromOffscreen = sender.url?.split("#")[0] === offscreenUrl;
  if (fromOffscreen && message?.type === "webbin-local/mcp-load-config") {
    readMcpConfig().then((config) => respond({ ok: true, config }), (error) => respond({ error: error.message }));
    return true;
  }
  if (fromOffscreen && message?.type === "webbin-local/mcp-revoke-confirmed") {
    readMcpConfig()
      .then((prev) => writeMcpConfig({ ...prev, enabled: false, pairToken: "", cloudFallback: false, pendingClearCloud: false, pendingRevoke: null }))
      .then(() => respond({ ok: true }), (error) => respond({ error: error.message }));
    return true;
  }
  if (fromOffscreen && message?.type === "webbin-local/mcp-cloud-cleared") {
    readMcpConfig()
      .then((prev) => writeMcpConfig({ ...prev, cloudFallback: false, pendingClearCloud: false }))
      .then(() => respond({ ok: true }), (error) => respond({ error: error.message }));
    return true;
  }

  // Settings page or extension content-script panel -> Background MCP management
  const fromSettings = sender.url?.split("#")[0] === chrome.runtime.getURL("settings.html");
  const fromExtensionUi = fromSettings || Boolean(sender.tab);
  if (fromExtensionUi && ["webbin-local/mcp-status", "webbin-local/mcp-save", "webbin-local/mcp-revoke"].includes(message?.type)) {
    handleSettingsMcp(message).then(respond, (error) => respond({ error: error.message }));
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
    if ((cfg.enabled && cfg.pairToken) || cfg.pendingRevoke?.pairToken) {
      await ensureService();
    }
  } catch {}
}

chrome.runtime.onStartup.addListener(autoStartBridgeIfEnabled);
chrome.runtime.onInstalled.addListener(autoStartBridgeIfEnabled);

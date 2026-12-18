const offscreenUrl = chrome.runtime.getURL("offscreen.html");
let starting;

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

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === "webbin-local/start") {
    starting ??= startService().finally(() => { starting = undefined; });
    starting.then(() => respond({ ok: true }), (error) => respond({ error: error.message }));
    return true;
  }
  if (message?.type === "webbin-local/settings") {
    chrome.tabs.create({ url: chrome.runtime.getURL("settings.html") + (message.section === "cloud" ? "#cloud" : "") })
      .then(() => respond({ ok: true }), (error) => respond({ error: error.message }));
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
    const stored = await chrome.storage.local.get("mcp_bridge_v1");
    if (stored?.mcp_bridge_v1?.enabled && stored?.mcp_bridge_v1?.pairToken) {
      starting ??= startService().finally(() => { starting = undefined; });
      await starting;
    }
  } catch {}
}

chrome.runtime.onStartup.addListener(autoStartBridgeIfEnabled);
chrome.runtime.onInstalled.addListener(autoStartBridgeIfEnabled);

import { createMcpBridgeClient } from "./mcp-handler.js";

const service = new Worker("local-service.js");
const pending = new Map();
const internalPending = new Map();

service.onmessage = ({ data: { id, result, error } }) => {
  const internal = internalPending.get(id);
  if (internal) {
    internalPending.delete(id);
    if (error) internal.reject(new Error(error));
    else internal.resolve(result);
    return;
  }
  const request = pending.get(id);
  if (!request) return;
  pending.delete(id);
  request.requests.delete(request.clientId);
  request.port.postMessage({ id: request.clientId, result, error });
};

function serviceCall(request, { signal, settingsPage = false } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("已取消")); return; }
    const id = crypto.randomUUID();
    const onAbort = () => {
      if (!internalPending.has(id)) return;
      internalPending.delete(id);
      service.postMessage({ id, cancel: true });
      reject(new Error("已取消"));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    internalPending.set(id, {
      resolve: (val) => { signal?.removeEventListener?.("abort", onAbort); resolve(val); },
      reject: (err) => { signal?.removeEventListener?.("abort", onAbort); reject(err); },
    });
    service.postMessage({ id, request, settingsPage });
  });
}

const mcp = createMcpBridgeClient({
  serviceCall,
  version: chrome.runtime.getManifest?.().version || "0.11.1",
  onRevokeConfirmed: () => {
    chrome.runtime.sendMessage({ type: "webbin-local/mcp-revoke-confirmed" }).catch(() => {});
  },
  onCloudCleared: () => {
    chrome.runtime.sendMessage({ type: "webbin-local/mcp-cloud-cleared" }).catch(() => {});
  },
});

// Offscreen document only uses chrome.runtime (never chrome.storage); load config from background SW.
chrome.runtime.sendMessage({ type: "webbin-local/mcp-load-config" })
  .then((reply) => {
    if (reply?.config) return mcp.applyConfig(reply.config);
  })
  .catch(() => {});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === "webbin-local/offscreen-mcp-status") {
    respond({ ok: true, status: mcp.getStatus() });
    return false;
  }
  if (message?.type === "webbin-local/offscreen-mcp-apply") {
    mcp.applyConfig(message.config)
      .then((res) => respond({ ok: true, ...res }))
      .catch((err) => respond({ error: err.message }));
    return true;
  }
  if (message?.type === "webbin-local/offscreen-mcp-revoke") {
    mcp.revoke(message.prevConfig)
      .then((res) => respond({ ok: true, ...res }))
      .catch((err) => respond({ error: err.message }));
    return true;
  }
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "webbin-local" || port.sender?.id !== chrome.runtime.id) return;
  const settingsPage = port.sender.url?.split("#")[0] === chrome.runtime.getURL("settings.html");
  const requests = new Map();
  function cancel(clientId) {
    const id = requests.get(clientId);
    if (!id) return;
    requests.delete(clientId);
    pending.delete(id);
    service.postMessage({ id, cancel: true });
  }
  port.onMessage.addListener(({ id: clientId, cancel: cancelled, request }) => {
    if (cancelled) { cancel(clientId); return; }
    if (typeof clientId !== "string" || requests.has(clientId)) return;
    const id = crypto.randomUUID();
    requests.set(clientId, id);
    pending.set(id, { port, clientId, requests });
    service.postMessage({ id, request, settingsPage });
  });
  port.onDisconnect.addListener(() => {
    for (const clientId of requests.keys()) cancel(clientId);
  });
});

const service = new Worker("local-service.js");
const pending = new Map();

service.onmessage = ({ data: { id, result, error } }) => {
  const request = pending.get(id);
  if (!request) return;
  pending.delete(id);
  request.requests.delete(request.clientId);
  request.port.postMessage({ id: request.clientId, result, error });
};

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

let port;
let opening;
const pending = new Map();
let nextId = 0;

async function connect() {
  if (port) return port;
  if (!opening) {
    opening = chrome.runtime.sendMessage({ type: "webbin-local/start" }).then((reply) => {
      if (!reply?.ok) throw new Error(reply?.error || "本地服务未能启动，请重新加载扩展。");
      const connection = chrome.runtime.connect({ name: "webbin-local" });
      connection.onMessage.addListener(({ id, result, error }) => pending.get(id)?.finish(error ? new Error(error) : null, result));
      connection.onDisconnect.addListener(() => {
        if (port === connection) port = undefined;
        for (const task of pending.values()) task.finish(new Error("本地服务已断开，请重试。"));
      });
      port = connection;
      return connection;
    }).finally(() => { opening = undefined; });
  }
  return opening;
}

export function localRequest(request, timeout = 120000) {
  const id = String(++nextId);
  function cancel(error) {
    const task = pending.get(id);
    if (!task) return;
    try { port?.postMessage({ id, cancel: true }); } catch { /* port already closed */ }
    task.finish(error);
  }
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => cancel(new Error("请求超时")), timeout);
    const finish = (error, result) => {
      if (!pending.delete(id)) return;
      clearTimeout(timer);
      if (error) reject(error); else resolve(result);
    };
    pending.set(id, { finish });
    connect().then((connection) => {
      if (pending.has(id)) connection.postMessage({ id, request });
    }).catch(finish);
  });
  promise.abort = () => cancel(new Error("已取消"));
  return promise;
}

export function localApi(method, path, body, options = {}) {
  return localRequest({ type: "api", method, path, body }, options.timeout);
}

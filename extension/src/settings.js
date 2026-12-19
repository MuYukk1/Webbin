import { localApi, localRequest } from "./client.js";

const form = document.querySelector("#ai-form");
const base = document.querySelector("#api-base");
const key = document.querySelector("#api-key");
const model = document.querySelector("#model");
const models = document.querySelector("#models");
const feedback = document.querySelector("#feedback");
const controls = [...form.querySelectorAll("input, button")];
const cloudForm = document.querySelector("#cloud-form");
const cloudResult = document.querySelector("#cloud-result");
const endpoint = document.querySelector("#endpoint");
const cloudKey = document.querySelector("#cloud-key");
cloudForm.addEventListener("submit", async event => {
  event.preventDefault();
  const submit = cloudForm.querySelector("button");
  submit.disabled = true;
  cloudResult.textContent = "正在验证…";
  try {
    await localRequest({type:"library",name:"configure",payload:{endpoint:endpoint.value, token:cloudKey.value}});
    cloudKey.value = "";
    cloudResult.textContent = "已连接。请回到收集箱刷新上传状态。";
  } catch (error) {
    cloudResult.textContent = error.message;
  } finally { submit.disabled = false; }
});
localRequest({type:"info"}).then(info => {
  if (!endpoint.value) endpoint.value = info.endpoint;
  if (info.connected) cloudResult.textContent = "已连接 " + info.endpoint;
}).catch(error => { cloudResult.textContent = error.message; });

async function update(action, message) {
  controls.forEach((control) => { control.disabled = true; });
  feedback.textContent = message;
  feedback.dataset.error = "false";
  try { await action(); }
  catch (error) { feedback.textContent = error.message; feedback.dataset.error = "true"; }
  finally { controls.forEach((control) => { control.disabled = false; }); }
}

function fill(settings) {
  base.value = settings.api_base || "";
  model.value = settings.model || "";
  key.value = "";
  key.placeholder = settings.api_key_masked ? `已保存 ${settings.api_key_masked}，留空保留` : "填写模型服务的 API Key";
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  update(async () => {
    await localApi("POST", "/api/settings", { api_base: base.value.trim(), api_key: key.value.trim(), model: model.value.trim() });
    fill(await localApi("GET", "/api/settings"));
    feedback.textContent = "AI 配置已保存。";
  }, "正在保存…");
});

document.querySelector("#refresh-models").addEventListener("click", () => update(async () => {
  const { models: ids } = await localApi("POST", "/api/models", {});
  models.replaceChildren(...ids.map((id) => Object.assign(document.createElement("option"), { value: id })));
  feedback.textContent = `已读取 ${ids.length} 个模型，可在模型框选择。`;
}, "正在读取已保存服务的模型…"));

update(async () => {
  fill(await localApi("GET", "/api/settings"));
  feedback.textContent = "";
}, "正在读取本地设置…");

// ---- 桌面 MCP 桥接设置 ----
const mcpForm = document.querySelector("#mcp-form");
const mcpEnabled = document.querySelector("#mcp-enabled");
const mcpPort = document.querySelector("#mcp-port");
const mcpToken = document.querySelector("#mcp-token");
const mcpCloudFallback = document.querySelector("#mcp-cloud-fallback");
const mcpRevoke = document.querySelector("#mcp-revoke");
const mcpResult = document.querySelector("#mcp-result");

function paintMcpStatus(status) {
  if (!status) return;
  mcpEnabled.checked = status.enabled === true;
  mcpPort.value = String(status.port || 21891);
  mcpCloudFallback.checked = status.cloudFallback === true;
  if (status.hasPairToken) mcpToken.placeholder = "已保存配对码（更换时重新粘贴）";
  else mcpToken.placeholder = "运行 --pair 获取";
  const map = {
    disabled: "未开启",
    connecting: "正在连接本机 MCP 服务…",
    connected: `已连接 127.0.0.1:${status.port}`,
    auth_error: status.error || "配对码无效",
    pending_revoke: status.error || "扩展已停用，但本机 MCP 未运行，尚未确认清除云端凭据。可运行 node integrations/mcp/server.mjs --clear-cloud 立即清除。",
    disconnected: status.pendingClearCloud
      ? "已关闭云端兜底（等待本机 MCP 上线后自动清除，不影响本地配对）。"
      : (status.error || "等待本机 MCP 服务启动…"),
  };
  mcpResult.textContent = map[status.state] || "未开启";
  mcpResult.dataset.error = (status.state === "auth_error" || status.state === "pending_revoke") ? "true" : "false";
}

async function sendMcpMessage(msg) {
  const reply = await chrome.runtime.sendMessage(msg);
  if (reply?.error) throw new Error(reply.error);
  return reply;
}

mcpForm?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const btn = mcpForm.querySelector("button[type=submit]");
  btn.disabled = true;
  mcpResult.textContent = "正在保存…";
  try {
    const reply = await sendMcpMessage({
      type: "webbin-local/mcp-save",
      config: {
        enabled: mcpEnabled.checked,
        port: Number(mcpPort.value) || 21891,
        pairToken: mcpToken.value.trim(),
        cloudFallback: mcpCloudFallback.checked,
      },
    });
    mcpToken.value = "";
    paintMcpStatus(reply?.status);
    setTimeout(() => sendMcpMessage({ type: "webbin-local/mcp-status" }).then((r) => paintMcpStatus(r?.status)).catch(() => {}), 800);
  } catch (err) {
    mcpResult.textContent = err.message;
    mcpResult.dataset.error = "true";
  } finally {
    btn.disabled = false;
  }
});

mcpRevoke?.addEventListener("click", async () => {
  mcpRevoke.disabled = true;
  try {
    const reply = await sendMcpMessage({ type: "webbin-local/mcp-revoke" });
    mcpToken.value = "";
    paintMcpStatus(reply?.status);
    if (reply?.confirmed !== false) {
      mcpResult.textContent = "已断开并确认清除本机 MCP 授权。";
      mcpResult.dataset.error = "false";
    }
  } catch (err) {
    mcpResult.textContent = err.message;
    mcpResult.dataset.error = "true";
  } finally {
    mcpRevoke.disabled = false;
  }
});

sendMcpMessage({ type: "webbin-local/mcp-status" }).then((r) => paintMcpStatus(r?.status)).catch(() => {});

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

let lastMcpStatus = null;

function paintMcpStatus(status) {
  if (!status) return;
  lastMcpStatus = status;
  mcpEnabled.checked = status.enabled === true;
  mcpPort.value = String(status.port || 21891);
  mcpCloudFallback.checked = status.cloudFallback === true;
  mcpToken.placeholder = status.paired ? "已配对（重新配对时输入新 8 位配对码）" : "如 4827 1936（5 分钟有效）";
  const map = {
    disabled: status.paired ? "已配对（当前已暂停）" : "未配对",
    connecting: "正在连接本机 MCP…",
    connected: `已连接 127.0.0.1:${status.port}`,
    auth_error: status.error || "设备授权已失效，请重新配对。",
    pending_revoke: status.error || "扩展端已停用，但本机 MCP 未运行，尚未确认清除云端兜底凭据。下次启动 MCP 会自动清除，或运行 npx -y webbin-mcp --revoke 立即清除。",
    disconnected: status.error || "已配对，等待 AI 客户端启动 Webbin MCP…",
  };
  mcpResult.textContent = map[status.state] || "未配对";
  mcpResult.dataset.error = (status.state === "auth_error" || status.state === "pending_revoke") ? "true" : "false";
}

async function sendMcpMessage(msg) {
  const reply = await chrome.runtime.sendMessage(msg);
  if (reply?.error) throw new Error(reply.error);
  return reply;
}

async function autoSaveMcpToggle() {
  try {
    const reply = await sendMcpMessage({
      type: "webbin-local/mcp-save",
      config: {
        enabled: mcpEnabled.checked,
        port: Number(mcpPort.value) || 21891,
        cloudFallback: mcpCloudFallback.checked,
      },
    });
    paintMcpStatus(reply?.status);
  } catch (err) {
    mcpResult.textContent = err.message;
    mcpResult.dataset.error = "true";
  }
}
mcpEnabled?.addEventListener("change", autoSaveMcpToggle);
mcpCloudFallback?.addEventListener("change", autoSaveMcpToggle);

mcpForm?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const btn = mcpForm.querySelector("button[type=submit]");
  btn.disabled = true;
  const code = mcpToken.value.trim();
  const port = Number(mcpPort.value) || 21891;
  mcpResult.textContent = code || !lastMcpStatus?.paired ? "正在校验一次性配对码…" : "正在保存…";
  try {
    const reply = (code || !lastMcpStatus?.paired)
      ? await sendMcpMessage({
          type: "webbin-local/mcp-pair",
          payload: { port, code, cloudFallback: mcpCloudFallback.checked },
        })
      : await sendMcpMessage({
          type: "webbin-local/mcp-save",
          config: { enabled: mcpEnabled.checked, port, cloudFallback: mcpCloudFallback.checked },
        });
    mcpToken.value = "";
    paintMcpStatus(reply?.status);
    setTimeout(() => sendMcpMessage({ type: "webbin-local/mcp-status" }).then((r) => paintMcpStatus(r?.status)).catch(() => {}), 600);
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
      mcpResult.textContent = "已断开并撤销本机 MCP 设备授权。";
      mcpResult.dataset.error = "false";
    } else {
      mcpResult.textContent = reply?.status?.error || "扩展端已停用；本机 MCP 未运行，如需清除云端凭据请运行 npx -y webbin-mcp --revoke。";
      mcpResult.dataset.error = "true";
    }
  } catch (err) {
    mcpResult.textContent = err.message;
    mcpResult.dataset.error = "true";
  } finally {
    mcpRevoke.disabled = false;
  }
});

sendMcpMessage({ type: "webbin-local/mcp-status" }).then((r) => paintMcpStatus(r?.status)).catch(() => {});

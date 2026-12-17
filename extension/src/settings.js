import { localApi, localRequest } from "./client.js";

const form = document.querySelector("form");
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

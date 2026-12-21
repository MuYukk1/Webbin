// 驱动真实面板,覆盖关闭后的监听器释放、旧 Worker 自动复用迁移、账号切换隔离与刷新容错。
import assert from "node:assert/strict";
import { runScript, findAll, byText, tabButton, scrollBodyOf, click, settle } from "./button-pos.domstub.mjs";

const A = "https://a.example.com";
const B = "https://b.example.com";
const LIB_A = "a".repeat(32);
const LIB_B = "b".repeat(32);
const defaultGroup = { id: "default", name: "默认", builtin: true };
const item = (id, extra = {}) => ({
  id: id.padEnd(32, "0").slice(0, 32),
  title: `资料 ${id}`,
  url: `https://example.com/${id}`,
  site: "example.com",
  type: "web",
  group_id: "default",
  created_at: 1,
  updated_at: 1,
  has_content: true,
  ...extra,
});
let checks = 0;
function check(name, result) { assert.ok(result, name); checks++; console.log("  ✓ " + name); }

function setup(init = {}, opts = {}) {
  const script = runScript({
    innerWidth: 1280, innerHeight: 800,
    href: "https://www.bilibili.com/bangumi/play/ep1", title: "测试链接",
    storeBox: { init: { worker: A, token: "test", ...init } },
  });
  const requests = [];
  const snapshots = opts.snapshots || {
    [A]: { library_id: LIB_A, server_time: 10, items: [item("a1")], groups: [defaultGroup, { id: "ga", name: "A 分组" }], deleted: [] },
    [B]: { library_id: LIB_B, server_time: 10, items: [item("b1")], groups: [defaultGroup, { id: "gb", name: "B 分组" }], deleted: [] },
  };
  let failSnapshotFor = opts.failSnapshotFor || null;

  script.env.GM_xmlhttpRequest = (request) => {
    const url = new URL(request.url);
    const entry = {
      worker: url.origin, path: url.pathname, request,
      reply: (body, status = 200) => request.onload({ status, responseText: JSON.stringify(body) }),
    };
    requests.push(entry);
    if (opts.holdSnapshot && url.pathname === "/api/sync/snapshot") return { abort() {} };
    queueMicrotask(() => {
      if (url.pathname === "/api/sync/info") {
        const lib = url.origin === B ? LIB_B : LIB_A;
        return entry.reply({ version: 1, library_id: lib });
      }
      if (url.pathname === "/api/sync/snapshot") {
        if (failSnapshotFor === url.origin) return request.onerror();
        return entry.reply(snapshots[url.origin] || { library_id: LIB_A, server_time: 10, items: [], groups: [], deleted: [] });
      }
      if (url.pathname === "/api/sync/items") {
        const body = JSON.parse(request.data || "{}");
        return entry.reply({ ok: true, id: body.item?.id, group_id: body.item?.group_id || "default" });
      }
      if (url.pathname === "/api/settings") return entry.reply({ api_base: "https://api.example.com/v1", model: "demo-model", api_key_masked: "sk-***1234", configured: true });
      if (url.pathname.startsWith("/api/item/")) return entry.reply({ ...item("body"), content: "正文" });
      return entry.reply({});
    });
    return { abort() {} };
  };
  script.env.setTimeout = (fn) => { fn(); return 0; };
  let promptQueue = [];
  script.env.window.prompt = () => promptQueue.shift();
  script.env.window.confirm = () => true;
  const toggle = script.menus.find(([name]) => name === "打开收集箱")[1];
  const body = () => scrollBodyOf(script.docEl);
  const selects = () => findAll(body(), (e) => e.tagName === "SELECT");
  const switchAccount = async (worker, token = "tok") => {
    click(tabButton(script.docEl, "设置"));
    await settle();
    const [storage] = findAll(body(), (e) => e.className === "wi-storage-panel");
    if (!storage.open) { storage.open = true; storage.fire("toggle"); }
    await settle();
    const urlInput = findAll(storage, (e) => e.tagName === "INPUT" && e.getAttribute("aria-label") === "Worker 地址")[0];
    const tokInput = findAll(storage, (e) => e.tagName === "INPUT" && e.getAttribute("aria-label") === "鉴权 Token")[0];
    assert.ok(urlInput && tokInput, "设置页内联 Cloudflare 输入框存在");
    urlInput.value = worker;
    urlInput.fire("input");
    tokInput.value = token;
    tokInput.fire("input");
    const btn = byText(storage, "保存并连接", "BUTTON") || byText(storage, "连接 Cloudflare", "BUTTON");
    assert.ok(btn, "设置页账号连接按钮存在");
    click(btn);
    await settle();
  };
  return {
    script, requests, toggle, body, selects, switchAccount, snapshots,
    setFailSnapshot(origin) { failSnapshotFor = origin; },
  };
}

console.log("分组监听器生命周期与旧 Worker 自动复用");
{
  const app = setup({ save_group_id: "ga" }, { holdSnapshot: true });
  const retired = [];
  for (let i = 0; i < 3; i++) {
    app.toggle();
    for (const select of app.selects()) {
      let updates = 0;
      const replace = select.replaceChildren.bind(select);
      select.replaceChildren = (...nodes) => { updates++; replace(...nodes); };
      retired.push(() => updates);
    }
    check("分组加载前下拉显示存在的默认选项", app.selects().every((s) => s.value === "default" && s.children.some((o) => o.value === s.value)));
    app.toggle();
  }
  app.toggle();
  check("加载期间不覆盖记忆的自定义分组", app.script.store.save_group_id === "ga");
  await settle();
  const snapReqs = app.requests.filter((r) => r.path === "/api/sync/snapshot");
  check("自动复用旧 Worker 地址并拉取同步快照", snapReqs.length >= 1 && snapReqs[0].worker === A);
  for (const r of snapReqs) r.reply(app.snapshots[A]);
  await settle();
  check("关闭面板的选择器不再收到分组更新", retired.length === 3 && retired.every((getUpdates) => getUpdates() === 0));
  check("折叠批量区未展开前仅挂载主分组选择器且恢复记忆分组", app.selects().length === 1 && app.selects()[0].value === "ga");
  const batchDetails = findAll(app.body(), (e) => e.tagName === "DETAILS")[0];
  assert.ok(batchDetails && !batchDetails.open, "批量保存折叠区默认收起");
  batchDetails.open = true;
  batchDetails.fire("toggle");
  check("展开批量区后按需挂载第二个选择器并恢复记忆分组", app.selects().length === 2 && app.selects().every((s) => s.value === "ga"));
  app.selects()[0].value = "default";
  app.selects()[0].fire("change");
  check("有效面板的两个选择器同步且持久化选择", app.selects().every((s) => s.value === "default") && app.script.store.save_group_id === "default");
}
{
  const app = setup({ save_group_id: "deleted" }, {
    snapshots: { [A]: { library_id: LIB_A, server_time: 10, items: [], groups: [defaultGroup], deleted: [] } },
  });
  app.toggle();
  await settle();
  check("失效记忆分组通过统一设置逻辑落盘为默认", app.script.store.save_group_id === "default" && app.selects().every((s) => s.value === "default"));
}

console.log("账号切换隔离与缓存清理");
{
  const app = setup();
  app.toggle();
  await settle();
  click(tabButton(app.script.docEl, "已保存"));
  await settle();
  check("旧 Worker 自动接入后直接展示 A 账号云端资料", app.body().textContent.includes("资料 a1"));
  check("不再出现旧版切换收集箱入口", !app.body().textContent.includes("切换到本地收集箱"));

  await app.switchAccount(B);
  click(tabButton(app.script.docEl, "已保存"));
  await settle();
  check("切换到 B 账号后立即清除 A 账号缓存并显示 B 资料", !app.body().textContent.includes("资料 a1") && app.body().textContent.includes("资料 b1"));

  click(tabButton(app.script.docEl, "当前页"));
  await settle();
  check("B 账号分组不会混入 A 分组", app.selects().every((s) => s.children.some((o) => o.value === "gb") && !s.children.some((o) => o.value === "ga")));

  await app.switchAccount(A);
  click(tabButton(app.script.docEl, "已保存"));
  await settle();
  check("切回 A 账号后只显示 A 账号资料且不混入 B 资料", app.body().textContent.includes("资料 a1") && !app.body().textContent.includes("资料 b1"));
}

console.log("离线容错与手动刷新恢复");
{
  const app = setup({ saved_list_group_v1: "ga" }, {
    snapshots: {
      [A]: {
        library_id: LIB_A,
        server_time: 10,
        items: [item("c0de1", { group_id: "ga", title: "资料 cacheda" })],
        groups: [defaultGroup, { id: "ga", name: "A 分组" }],
        deleted: [],
      },
    },
  });
  app.toggle();
  await settle();
  click(tabButton(app.script.docEl, "已保存"));
  await settle();
  check("首次拉取后恢复记忆的列表分组筛选", app.selects()[0].value === "ga" && app.body().textContent.includes("资料 cacheda"));

  app.setFailSnapshot(A);
  click(byText(app.body(), "刷新", "BUTTON"));
  await settle();
  check("网络异常刷新失败时保留已缓存的账号资料", app.body().textContent.includes("资料 cacheda"));

  app.setFailSnapshot(null);
  app.snapshots[A].items = [item("f00d1", { group_id: "ga", title: "资料 fresha" })];
  click(byText(app.body(), "刷新", "BUTTON"));
  await settle();
  check("恢复网络后手动刷新拿到最新资料", app.body().textContent.includes("资料 fresha"));
}

console.log(`\n${checks} passed, 0 failed`);

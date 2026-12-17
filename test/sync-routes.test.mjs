// 同步路由逻辑集成测试(stub KV,不跑真实 LLM/网络)
// 与 wrangler.toml 的 Text 模块规则一致:*.user.js 按纯文本导入
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".user.js")) {
      const source = "export default " + JSON.stringify(readFileSync(fileURLToPath(url), "utf8"));
      return { source, format: "module", shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { default: mod } = await import("../index.js");

function makeKV() {
  return {
    store: new Map(),
    puts: 0,
    async get(k, t) {
      const v = this.store.get(k);
      return v == null ? null : (t === "json" ? JSON.parse(v) : v);
    },
    async put(k, v) { this.puts++; this.store.set(k, String(v)); },
    async delete(k) { this.store.delete(k); },
    async list({ prefix }) {
      return {
        keys: [...this.store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      };
    },
  };
}

function makeEnv(KV, TOKEN = "test-token") {
  return { KV, TOKEN };
}

let env = makeEnv(makeKV());

async function req(method, path, body, token = "test-token", targetEnv = env) {
  const r = await mod.fetch(new Request("https://w.dev" + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { "x-token": token } : {}) },
    body: body == null ? undefined : JSON.stringify(body),
  }), targetEnv);
  return { status: r.status, data: await r.json() };
}

let pass = 0, fail = 0;
function t(name, cond) { cond ? pass++ : fail++; console.log(cond ? "  ✓" : "  ✗", name); }

let seq = 0;
function makeItem(overrides = {}) {
  seq++;
  return {
    id: seq.toString(16).padStart(32, "0"),
    url: `https://example.com/p/${seq}`,
    title: `测试条目 ${seq}`,
    site: "example.com",
    type: "web",
    content: `正文内容 ${seq}`,
    created_at: 1760000000000 + seq,
    group_id: "default",
    ...overrides,
  };
}

// ---- 鉴权与库信息 ----
t("sync info 需要鉴权", (await req("GET", "/api/sync/info", null, null)).status === 401);
t("sync items 需要鉴权", (await req("POST", "/api/sync/items", { library_id: "0".repeat(32), item: {} }, null)).status === 401);

const info1 = await req("GET", "/api/sync/info");
t("sync info 返回 version 与 32 位小写十六进制库 ID",
  info1.status === 200 && info1.data.version === 1 && /^[a-f0-9]{32}$/.test(info1.data.library_id));
t("sync info 仅返回约定字段",
  JSON.stringify(Object.keys(info1.data).sort()) === JSON.stringify(["library_id", "version"]));
const lib = info1.data.library_id;
t("库 ID 持久化且重复读取稳定", (await req("GET", "/api/sync/info")).data.library_id === lib);
const rotatedEnv = makeEnv(env.KV, "rotated-token");
const infoRotated = await req("GET", "/api/sync/info", null, "rotated-token", rotatedEnv);
t("库 ID 不依赖口令/TOKEN 轮换", infoRotated.status === 200 && infoRotated.data.library_id === lib);

// ---- 首次上传(默认组) ----
const item1 = makeItem({ kind: "subtitle", summary: "已有总结", summarized_at: 1760000001234 });
const post1 = await req("POST", "/api/sync/items", { library_id: lib, item: item1, group_name: "" });
t("同步新条目成功(默认组可传空 group_name)",
  post1.status === 200 && post1.data.ok === true && post1.data.id === item1.id
  && post1.data.library_id === lib && post1.data.duplicate === false && post1.data.group_id === "default");
t("同步响应字段符合约定",
  JSON.stringify(Object.keys(post1.data).sort()) === JSON.stringify(["duplicate", "group_id", "id", "library_id", "ok"]));

const stored1 = await req("GET", "/api/item/" + item1.id);
t("保留原 ID、创建时间与白名单字段",
  stored1.status === 200 && stored1.data.id === item1.id && stored1.data.created_at === item1.created_at
  && stored1.data.url === item1.url && stored1.data.title === item1.title && stored1.data.site === item1.site
  && stored1.data.type === item1.type && stored1.data.content === item1.content
  && stored1.data.kind === "subtitle" && stored1.data.summary === "已有总结"
  && stored1.data.summarized_at === item1.summarized_at && stored1.data.group_id === "default");
t("新条目归档状态为 pending/archive=null", stored1.data.status === "pending" && stored1.data.archive === null);

const itemMin = makeItem();
const postMin = await req("POST", "/api/sync/items", { library_id: lib, item: itemMin });
const storedMin = await req("GET", "/api/item/" + itemMin.id);
t("默认组可省略 group_name 且可选字段有默认值",
  postMin.status === 200 && postMin.data.group_id === "default"
  && storedMin.data.summary === "" && storedMin.data.summarized_at === 0 && !("kind" in storedMin.data));

// ---- 重复重试:保留既有总结/分组/归档 ----
await req("POST", "/api/groups", { action: "create", name: "技术" });
const groupsNow = await req("GET", "/api/groups");
const techId = groupsNow.data.groups.find((g) => g.name === "技术").id;
await req("POST", "/api/group/assign", { ids: [item1.id], group_id: techId });
await req("POST", "/api/status", { id: item1.id, status: "archived", summary: "服务端总结", archive: "done" });

const beforeRetryPuts = env.KV.puts;
const retry = await req("POST", "/api/sync/items", {
  library_id: lib,
  item: { ...item1, summary: "", summarized_at: 0 },
  group_name: "",
});
t("同 ID 同内容重试成功且 duplicate=true",
  retry.status === 200 && retry.data.ok === true && retry.data.duplicate === true
  && retry.data.id === item1.id && retry.data.library_id === lib);
t("重试返回既有分组而非按 group_name 重置", retry.data.group_id === techId);
const afterRetry = await req("GET", "/api/item/" + item1.id);
t("重试不重置总结/分组/归档",
  afterRetry.data.summary === "服务端总结" && afterRetry.data.group_id === techId
  && afterRetry.data.status === "archived" && afterRetry.data.archive === "done");
t("重试不重写 KV", env.KV.puts === beforeRetryPuts);

// ---- 同 ID 不同内容冲突 ----
const conflict = await req("POST", "/api/sync/items", {
  library_id: lib,
  item: { ...item1, content: "篡改正文" },
  group_name: "",
});
t("同 ID 不同内容返回 409", conflict.status === 409 && typeof conflict.data.error === "string");
const afterConflict = await req("GET", "/api/item/" + item1.id);
t("冲突不覆盖既有条目", afterConflict.data.content === item1.content && afterConflict.data.summary === "服务端总结");

const conflictTitle = await req("POST", "/api/sync/items", {
  library_id: lib,
  item: { ...item1, title: "改标题" },
  group_name: "",
});
t("同 ID 标题变化也判定冲突", conflictTitle.status === 409);

// ---- 分组映射 ----
const item2 = makeItem({ group_id: "a".repeat(32), kind: "comment" });
const post2 = await req("POST", "/api/sync/items", { library_id: lib, item: item2, group_name: "前端" });
t("非默认分组按 group_name 自动创建",
  post2.status === 200 && post2.data.group_id !== "default" && /^[a-f0-9]{32}$/.test(post2.data.group_id));
const groupsAfter2 = await req("GET", "/api/groups");
const fe = groupsAfter2.data.groups.find((g) => g.name === "前端");
t("新建分组出现在分组列表", !!fe && fe.id === post2.data.group_id);
const stored2 = await req("GET", "/api/item/" + item2.id);
t("条目保存映射后的分组 ID", stored2.data.group_id === post2.data.group_id && stored2.data.kind === "comment");

const item3 = makeItem({ group_id: "b".repeat(32) });
const post3 = await req("POST", "/api/sync/items", { library_id: lib, item: item3, group_name: "前端" });
t("同名分组复用已有分组", post3.status === 200 && post3.data.group_id === post2.data.group_id);
const groupsAfter3 = await req("GET", "/api/groups");
t("复用分组不重复创建", groupsAfter3.data.groups.filter((g) => g.name === "前端").length === 1);

const item4 = makeItem({ group_id: "c".repeat(32) });
const post4 = await req("POST", "/api/sync/items", { library_id: lib, item: item4, group_name: "默认" });
t("显式 group_name=默认 映射到默认组且不新建组",
  post4.status === 200 && post4.data.group_id === "default"
  && !(await req("GET", "/api/groups")).data.groups.some((g) => !g.builtin && g.name === "默认"));

const itemBadGroup = makeItem({ group_id: "c".repeat(32) });
const noName = await req("POST", "/api/sync/items", { library_id: lib, item: itemBadGroup, group_name: "" });
t("非默认分组缺 group_name 被拒且不落入默认组",
  noName.status === 400 && (await req("GET", "/api/item/" + itemBadGroup.id)).status === 404);

const itemLongGroup = makeItem({ group_id: "c".repeat(32) });
const longGroup = await req("POST", "/api/sync/items", {
  library_id: lib, item: itemLongGroup, group_name: "组".repeat(51),
});
t("超长 group_name 被拒且不入库",
  longGroup.status === 400 && (await req("GET", "/api/item/" + itemLongGroup.id)).status === 404);

const itemNonStrGroup = makeItem({ group_id: "c".repeat(32) });
const nonStrGroup = await req("POST", "/api/sync/items", {
  library_id: lib, item: itemNonStrGroup, group_name: 123,
});
t("非字符串 group_name 被拒", nonStrGroup.status === 400);

// ---- 分组数量上限(隔离 KV) ----
{
  const limitKV = makeKV();
  const limitEnv = makeEnv(limitKV);
  const limitInfo = await req("GET", "/api/sync/info", null, "test-token", limitEnv);
  const fullGroups = Array.from({ length: 50 }, (_, i) => ({
    id: (i + 1).toString(16).padStart(32, "0"),
    name: `组${i}`,
  }));
  await limitKV.put("groups", JSON.stringify(fullGroups));
  const overItem = makeItem({ group_id: "d".repeat(32) });
  const over = await req("POST", "/api/sync/items", {
    library_id: limitInfo.data.library_id, item: overItem, group_name: "新组",
  }, "test-token", limitEnv);
  t("分组数量达上限时拒绝新建分组",
    over.status === 400 && (await req("GET", "/api/item/" + overItem.id, null, "test-token", limitEnv)).status === 404);
  const reuseItem = makeItem({ group_id: "d".repeat(32) });
  const reuse = await req("POST", "/api/sync/items", {
    library_id: limitInfo.data.library_id, item: reuseItem, group_name: "组0",
  }, "test-token", limitEnv);
  t("达到分组上限仍可复用已有分组",
    reuse.status === 200 && reuse.data.group_id === (1).toString(16).padStart(32, "0"));
}

// ---- 换库与 library_id 校验 ----
{
  const libBKV = makeKV();
  const libBEnv = makeEnv(libBKV);
  const infoB = await req("GET", "/api/sync/info", null, "test-token", libBEnv);
  t("不同 KV 生成不同库 ID", infoB.status === 200 && infoB.data.library_id !== lib);
  const crossItem = makeItem();
  const cross = await req("POST", "/api/sync/items", {
    library_id: lib, item: crossItem, group_name: "",
  }, "test-token", libBEnv);
  t("换库后旧 library_id 被拒(409)且不入库",
    cross.status === 409 && (await req("GET", "/api/item/" + crossItem.id, null, "test-token", libBEnv)).status === 404);

  const freshKV = makeKV();
  const freshEnv = makeEnv(freshKV);
  const beforeInfo = await req("POST", "/api/sync/items", {
    library_id: "a".repeat(32), item: makeItem(), group_name: "",
  }, "test-token", freshEnv);
  t("未初始化库拒绝上传", beforeInfo.status === 409);
}
t("library_id 格式非法返回 400",
  (await req("POST", "/api/sync/items", { library_id: "ABC", item: makeItem(), group_name: "" })).status === 400);
t("缺少 library_id 返回 400",
  (await req("POST", "/api/sync/items", { item: makeItem(), group_name: "" })).status === 400);

// ---- 字段校验与上限 ----
{
  const cases = [
    ["id 非 32 位小写 hex", { id: "A".repeat(32) }],
    ["id 长度不足", { id: "abc" }],
    ["url 非 http(s)", { url: "ftp://example.com/x" }],
    ["url 不合法", { url: "not a url" }],
    ["title 超长", { title: "x".repeat(501) }],
    ["site 超长", { site: "x".repeat(256) }],
    ["site 为空", { site: "   " }],
    ["type 非法", { type: "video" }],
    ["content 超限", { content: "x".repeat(4 * 1024 * 1024 + 1) }],
    ["created_at 非数字", { created_at: "1760000000000" }],
    ["created_at 为负", { created_at: -1 }],
    ["created_at 非整数", { created_at: 1.5 }],
    ["group_id 为空", { group_id: "" }],
    ["group_id 非字符串", { group_id: 123 }],
    ["kind 非字符串", { kind: 123 }],
    ["kind 超长", { kind: "k".repeat(33) }],
    ["summary 非字符串", { summary: 123 }],
    ["summary 超长", { summary: "s".repeat(100001) }],
    ["summarized_at 非数字", { summarized_at: "x" }],
    ["summarized_at 为负", { summarized_at: -1 }],
  ];
  for (const [name, overrides] of cases) {
    const item = makeItem(overrides);
    const res = await req("POST", "/api/sync/items", { library_id: lib, item, group_name: "" });
    t("字段校验:" + name + " 被拒", res.status === 400 && (await req("GET", "/api/item/" + item.id)).status === 404);
  }

  const extraItem = makeItem();
  const extraRes = await req("POST", "/api/sync/items", {
    library_id: lib, item: { ...extraItem, evil: "x" }, group_name: "",
  });
  t("item 含任意键被拒且不保存",
    extraRes.status === 400 && (await req("GET", "/api/item/" + extraItem.id)).status === 404);

  const missingUrl = makeItem();
  delete missingUrl.url;
  t("item 缺必填字段被拒",
    (await req("POST", "/api/sync/items", { library_id: lib, item: missingUrl, group_name: "" })).status === 400);
  t("item 非对象被拒",
    (await req("POST", "/api/sync/items", { library_id: lib, item: [], group_name: "" })).status === 400);
  t("请求体非对象被拒",
    (await req("POST", "/api/sync/items", [], "test-token")).status === 400);

  const badJson = await mod.fetch(new Request("https://w.dev/api/sync/items", {
    method: "POST",
    headers: { "content-type": "application/json", "x-token": "test-token" },
    body: "{bad",
  }), env);
  t("非法 JSON 请求体返回 400", badJson.status === 400);
}

// ---- 旧 API 兼容与既有数据保留 ----
{
  const oldSave = await req("POST", "/api/save", {
    url: "https://legacy.example.com/a", title: "旧接口", content: "旧正文", type: "web", kind: "subtitle",
  });
  t("旧 /api/save 兼容并支持可选 kind",
    oldSave.status === 200 && /^[a-f0-9]{32}$/.test(oldSave.data.id)
    && oldSave.data.kind === "subtitle" && oldSave.data.status === "pending");
  const oldSaveNoKind = await req("POST", "/api/save", {
    url: "https://legacy.example.com/b", title: "旧接口无 kind",
  });
  t("旧 /api/save 不传 kind 保持原格式",
    oldSaveNoKind.status === 200 && !("kind" in oldSaveNoKind.data));
  t("旧 /api/save 非法 kind 被拒",
    (await req("POST", "/api/save", { url: "https://legacy.example.com/c", kind: 123 })).status === 400);

  const listAll = await req("GET", "/api/items");
  const oldRow = listAll.data.items.find((x) => x.id === oldSave.data.id);
  const noKindRow = listAll.data.items.find((x) => x.id === oldSaveNoKind.data.id);
  t("旧 /api/items 兼容并保留既有条目与 kind",
    oldRow && oldRow.kind === "subtitle" && oldRow.title === "旧接口"
    && noKindRow && !("kind" in noKindRow)
    && listAll.data.items.some((x) => x.id === item1.id)
    && listAll.data.items.some((x) => x.id === item2.id));
  const full = await req("GET", "/api/items?full=1");
  t("全量列表包含同步条目与 kind",
    full.data.items.find((x) => x.id === item2.id)?.kind === "comment");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

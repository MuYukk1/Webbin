import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLibrary } from "../../userscript/src/core/library.js";
import { createLocalStore } from "../src/local-store.js";

const id = (n) => String(n).padStart(32, "0");
const item = (n, group_id = "default") => ({
  id: id(n), url: `https://example.com/${n}`, title: `文章 ${n}`, content: "正文", type: "web", group_id, created_at: n,
});
const backup = (items, groups = []) => ({ format: "webbin-local", version: 1, items, groups });
const fresh = () => createLocalStore({ databaseName: crypto.randomUUID() });

test("IndexedDB 保存后可以从新的连接读取，按前缀分页", async () => {
  const databaseName = crypto.randomUUID();
  const store = createLocalStore({ databaseName });
  for (let n = 1; n <= 3; n++) await store.put(`item:${id(n)}`, JSON.stringify(item(n)));
  await store.put("settings", JSON.stringify({ api_key: "synthetic" }));
  const reopened = createLocalStore({ databaseName });
  assert.deepEqual(await reopened.get(`item:${id(1)}`, "json"), item(1));
  const first = await reopened.list({ prefix: "item:", limit: 2 });
  assert.deepEqual(first.keys.map(({ name }) => name), [`item:${id(1)}`, `item:${id(2)}`]);
  assert.equal(first.list_complete, false);
  const second = await reopened.list({ prefix: "item:", limit: 2, cursor: first.cursor });
  assert.deepEqual(second.keys.map(({ name }) => name), [`item:${id(3)}`]);
  assert.equal(second.list_complete, true);
  await reopened.delete(`item:${id(1)}`);
  assert.equal(await store.get(`item:${id(1)}`), null);
});

test("导入保留原条目，合并同名分组，导出排除模型密钥", async () => {
  const store = fresh();
  const group = { id: id(8), name: "资料" };
  await store.put("settings", JSON.stringify({ api_key: "synthetic" }));
  await store.importLibrary(backup([item(1, group.id)], [group]));
  const otherGroup = { id: id(9), name: "资料" };
  const result = await store.importLibrary(backup([{ ...item(1), content: "覆盖" }, item(2, otherGroup.id)], [otherGroup]));
  assert.deepEqual(result, { itemsAdded: 1, groupsAdded: 0, itemsSkipped: 1 });
  const exported = await store.exportLibrary();
  assert.deepEqual(exported.groups, [group]);
  assert.equal(exported.items[0].content, "正文");
  assert.equal(exported.items[1].group_id, group.id);
  assert.doesNotMatch(JSON.stringify(exported), /synthetic|api_key/);
});

test("错误的条目使整份备份被拒绝，已保存资料保持原样", async () => {
  const store = fresh();
  await store.importLibrary(backup([item(1)]));
  const before = await store.exportLibrary();
  await assert.rejects(async () => store.importLibrary(backup([item(2), { ...item(3), url: "javascript:void(0)" }])), /条目格式/);
  assert.deepEqual(await store.exportLibrary(), before);
});

test("v0.9.5 本地库升级按需建索引，不重写原始正文，连接后新收藏自动入账号队列",async()=>{
  const databaseName=crypto.randomUUID();
  const db=createLocalStore({databaseName});
  const initial=JSON.stringify(item(1));
  await db.put("item:"+id(1), initial);
  const options={schedule:()=>{}};
  const transport=async(ep,tk,path)=>path.includes("/sync/snapshot")
    ? {status:200,data:{library_id:"e".repeat(32),server_time:Date.now(),groups:[],items:[],deleted:[]}}
    : {status:200,data:{version:1,library_id:"e".repeat(32)}};
  const lib=createLibrary(db,transport,options);
  assert.equal((await lib.info()).count,1);
  assert.equal(await db.get("item:"+id(1)),initial);
  assert.equal((await db.get("meta:"+id(1),"json")).has_content,true);
  await lib.action("configure",{endpoint:"https://example.com",token:"synthetic"});
  const saved=await lib.api("POST","/api/save",{...item(2),kind:"comments"});
  assert.equal(saved.origin,"account");
  const reloaded=createLibrary(createLocalStore({databaseName}),transport,options);
  const info=await reloaded.info();
  assert.equal(info.pending,1);
  assert.equal(info.localCount,1);
  assert.equal(info.accountCount,1);
  const data=await reloaded.backup();
  assert.equal(data.items.find(x=>x.id===id(1)).title,"文章 1");
  assert.equal(JSON.stringify(data).includes("synthetic"),false);
  await reloaded.api("DELETE","/api/item/"+saved.id);
  assert.equal((await reloaded.info()).pending,0);
});

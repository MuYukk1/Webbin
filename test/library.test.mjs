import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { createLibrary } from "../userscript/src/core/library.js";
import { createGMStore } from "../userscript/src/storage/gm.js";
import { backupVolumes } from "../userscript/src/core/backup.js";
import { listItems } from "../userscript/src/core/collection.js";

registerHooks({load(url, context, next) {
  if (url.endsWith(".user.js")) return {source:"export default ''",format:"module",shortCircuit:true};
  return next(url,context);
}});
const {default:worker} = await import("../index.js");

function memory() {
  const data = new Map(), reads = [];
  const gm = {
    keys:()=>[...data.keys()],
    get(k, d) { reads.push(k); return data.get(k) ?? d; },
    set:(k,v)=>data.set(k,v), remove:k=>data.delete(k),
  };
  return {data, reads, gm, store:createGMStore(gm)};
}
const video = {title:"示例", url:"https://example.net/video", type:"bilibili", kind:"subtitle", content:"[0:00] 字幕"};
const save = (lib,extra={}) => lib.api("POST","/api/save",{...video,...extra});
const target = {endpoint:"https://worker.example",token:"fixture-only"};
const settings = {gm:true,schedule:()=>{}};

function server() {
  const {store:KV} = memory();
  const calls = [];
  async function transport(endpoint,token,path,body) {
    calls.push({endpoint, path, body});
    const request = new Request(endpoint+path,{
      method:body?"POST":"GET",headers:{"x-token":token},
      body:body ? JSON.stringify(body) : undefined,
    });
    const response = await worker.fetch(request,{TOKEN:target.token,KV});
    return {status:response.status,data:await response.json()};
  }
  return {KV,transport,calls};
}

test("GM library keeps metadata separate across tabs, preserves groups, supports volumes", async () => {
  const {store,reads} = memory();
  const a = createLibrary(store,undefined,settings), b = createLibrary(store,undefined,settings);
  await a.api("POST","/api/groups",{action:"create",name:"实验"});
  const group_id = (await b.api("GET","/api/groups")).groups[1].id;
  const [sub,comments] = await Promise.all([save(a,{group_id}),save(b,{kind:"comments",content:"回复"})]);
  reads.length = 0;
  const rows = (await a.api("GET","/api/items")).items;
  assert.equal(rows.length,2);
  assert.ok(!rows.some(row=>"content" in row));
  const stats = await b.info();
  assert.equal(stats.byKind.comments.count,1);
  assert.equal(stats.byKind.subtitle.count,1);
  assert.equal(stats.count,2);
  assert.ok(!reads.some(k=>k.includes("item:")));
  assert.equal((await b.api("GET","/api/item/"+sub.id)).content,video.content);
  const size = Math.max(...rows.map(row=>row.bytes));
  const volumes = backupVolumes(rows,[],size+600);
  assert.equal(volumes.length,2);
  assert.throws(()=>backupVolumes(rows,[],1));
  const clean = createLibrary(memory().store,undefined,settings);
  for(const ids of volumes) {
    const data = await a.backup({ids});
    assert.equal((await clean.restore(data)).itemsAdded,1);
    assert.equal((await clean.restore(data)).itemsSkipped,1);
  }
  assert.equal((await clean.api("GET","/api/item/"+sub.id)).group_id,group_id);
  assert.equal((await clean.info(true)).count,2);
  await b.api("DELETE","/api/item/"+comments.id);
  assert.equal((await a.info()).count,1);
});

test("legacy GM list is never the source of truth; failed writes surface and leave no successful item",async()=>{
  const {gm,store,data} = memory();
  gm.set=(k,v)=>{ if(k.includes("item:")) throw new Error("quota"); data.set(k,v); };
  const lib = createLibrary(store,undefined,settings);
  await assert.rejects(save(lib),/quota/);
  assert.equal((await lib.info()).count,0);
  assert.equal(data.size,0);
});

test("account-space model: offline local vs connected account auto-sync, moveToAccount, lost response retry", async () => {
  const {store} = memory(), remote = server();
  let now = 10000, drop = true;
  const transport = async (...args) => {
    const result = await remote.transport(...args);
    if (drop && args[2] === "/api/sync/items") { drop = false; throw new Error("response lost"); }
    return result;
  };
  const opts = { ...settings, now: () => now };
  const lib = createLibrary(store, transport, opts);

  // 未连接时保存 → 归属「仅本机」
  await lib.api("POST", "/api/groups", { action: "create", name: "本地组" });
  const localGid = (await lib.api("GET", "/api/groups")).groups[1].id;
  const localItem = await save(lib, { group_id: localGid, title: "仅本机资料" });
  assert.equal(localItem.origin, "local");

  // 连接账号 A → 本机资料仍归本机；此后新保存自动归属账号 A 并同步
  await lib.action("configure", target);
  const afterConn = await lib.info();
  assert.equal(afterConn.connected, true);
  assert.equal(afterConn.localCount, 1);
  assert.equal(afterConn.accountCount, 0);
  assert.ok(!JSON.stringify(await lib.backup()).includes(target.token));
  assert.ok(!JSON.stringify(afterConn).includes(target.token));

  const cloudItem = await save(lib, { kind: "comments", content: "楼中楼", title: "账号新资料" });
  assert.equal(cloudItem.origin, "account");
  await lib.uploads.drain();
  // 首写响应丢失 → 仍待重试，云端已有一份
  assert.equal((await lib.info()).pending, 1);
  assert.deepEqual(await listItems(remote.KV), [cloudItem.id]);

  // 重启后幂等重试成功，不重复创建
  now += 5000;
  const restarted = createLibrary(store, transport, opts);
  await restarted.uploads.drain();
  assert.equal((await restarted.info()).pending, 0);
  assert.equal((await restarted.info()).accountCount, 1);
  assert.equal((await listItems(remote.KV)).length, 1);

  // 合并列表同时包含账号与本机条目
  const merged = await restarted.api("GET", "/api/items");
  assert.equal(merged.connected, true);
  assert.equal(merged.items.length, 2);
  assert.equal(merged.items.find((x) => x.id === localItem.id).origin, "local");
  assert.equal(merged.items.find((x) => x.id === cloudItem.id).origin, "account");

  // 主动把本机条目移入当前账号：从 local 移除，转入 account 并映射分组
  await restarted.action("moveToAccount", { ids: [localItem.id] });
  await restarted.uploads.drain();
  const movedInfo = await restarted.info();
  assert.equal(movedInfo.localCount, 0);
  assert.equal(movedInfo.accountCount, 2);
  assert.equal((await listItems(remote.KV)).length, 2);
  const uploaded = await remote.KV.get("item:" + localItem.id, "json");
  assert.equal(uploaded.created_at, localItem.created_at);
  assert.equal((await remote.KV.get("groups", "json"))[0].name, "本地组");
  assert.equal(uploaded.kind, "subtitle");
});

test("multi-device sync: on-demand body fetch, tombstone delete propagation, and field-level LWW merge", async () => {
  const remote = server();
  let now = 20000;
  const dev1 = createLibrary(memory().store, remote.transport, { ...settings, now: () => now });
  const dev2Mem = memory();
  const dev2 = createLibrary(dev2Mem.store, remote.transport, { ...settings, now: () => now });

  await dev1.action("configure", target);
  await dev2.action("configure", target);

  // 设备 1 保存两条到账号 A
  const itemA = await save(dev1, { title: "文章 A", content: "完整正文 A" });
  const itemB = await save(dev1, { title: "文章 B", content: "完整正文 B" });
  await dev1.uploads.drain();

  // 设备 2 同步快照 → 列表立即可见，但正文尚未下载
  await dev2.action("sync");
  const dev2List = (await dev2.api("GET", "/api/items")).items;
  assert.equal(dev2List.length, 2);
  assert.equal(dev2List.find((x) => x.id === itemA.id).content_cached, false);

  // 设备 2 点开详情 → 按需拉取正文并缓存
  const fullA = await dev2.api("GET", "/api/item/" + itemA.id);
  assert.equal(fullA.content, "完整正文 A");
  assert.equal((await dev2.info()).accountCachedCount, 1);

  // 多端并发：设备 1 给 itemA 改分组(t=21000)，设备 2 给 itemA 写 AI 总结(t=22000)
  now = 21000;
  await dev1.api("POST", "/api/groups", { action: "create", name: "前端" });
  const feGroup = (await dev1.api("GET", "/api/groups")).groups.find((g) => g.name === "前端");
  await dev1.api("POST", "/api/group/assign", { ids: [itemA.id], group_id: feGroup.id });
  await dev1.uploads.drain();

  now = 22000;
  await dev2.kv.put("item:" + itemA.id, JSON.stringify({ ...fullA, summary: "AI 总结 A", summarized_at: now }));
  await dev2.uploads.drain();

  // 设备 1 同步后同时拥有「前端」分组与「AI 总结 A」
  await dev1.action("sync");
  const syncedA = (await dev1.api("GET", "/api/items")).items.find((x) => x.id === itemA.id);
  assert.equal(syncedA.group_id, feGroup.id);
  assert.equal(syncedA.has_summary, true);
  assert.equal(syncedA.summary, "AI 总结 A");

  // 多端删除传播：设备 1 删除 itemB → 写入墓碑 → 设备 2 同步后自动删除本地缓存
  now = 23000;
  await dev1.api("DELETE", "/api/item/" + itemB.id);
  await dev1.uploads.drain();
  await dev2.action("sync");
  const dev2AfterDel = (await dev2.api("GET", "/api/items")).items;
  assert.deepEqual(dev2AfterDel.map((x) => x.id), [itemA.id]);
});

test("disconnect wipes ALL account caches (including orphans), rescues unsynced items, never touches local; network errors never wipe", async () => {
  const mem = memory();
  const first = server(), second = server();
  let offline = false;
  const transport = async (...args) => {
    if (offline) throw new Error("无法连接 Worker");
    return (args[0] === target.endpoint ? first : second).transport(...args);
  };
  const lib = createLibrary(mem.store, transport, settings);

  // 1) 未连接时存一条「仅本机」资料
  const pureLocal = await save(lib, { title: "纯本机资料" });

  // 2) 连账号 A，存一条已同步 + 一条离线未同步
  await lib.action("configure", target);
  const syncedA = await save(lib, { title: "A 已同步" });
  await lib.uploads.drain();
  offline = true;
  const unsyncedA = await save(lib, { title: "A 离线新收藏" });
  // 断网期间尝试同步失败，绝不清空配置和缓存！
  await assert.rejects(lib.action("sync"));
  assert.equal((await lib.info()).connected, true);
  assert.equal((await lib.info()).accountCount, 2);

  // 3) 人为制造账号 A 之外的第三方孤儿缓存（模拟异常跳切残留）
  await mem.store.put("acct:" + "e".repeat(32) + ":meta:" + "9".repeat(32), JSON.stringify({
    id: "9".repeat(32), title: "残留孤儿", sync_state: "synced",
  }));

  // 4) 恢复联网并切到账号 B → 自动回收 A 与孤儿缓存，且把 A 未同步的离线收藏转存回「仅本机」
  offline = false;
  await lib.action("configure", { ...target, endpoint: "https://second.example" });
  assert.equal((await listItems(second.KV)).length, 0);
  const afterSwitch = await lib.info();
  assert.equal(afterSwitch.localCount, 2); // pureLocal + rescued unsyncedA!
  assert.equal(afterSwitch.accountCount, 0);
  const rescued = await lib.api("GET", "/api/item/" + unsyncedA.id);
  assert.equal(rescued.origin, "local");
  // 孤儿缓存已被彻底回收
  assert.equal((await mem.store.list({ prefix: "acct:" + "e".repeat(32) })).keys.length, 0);

  // 5) 在账号 B 下再保存一条同步 + 一条离线未同步，并人为塞一个残留账号键，然后显式点「断开连接」
  const syncedB = await save(lib, { title: "B 已同步" });
  await lib.uploads.drain();
  offline = true;
  const unsyncedB = await save(lib, { title: "B 离线新收藏" });
  await mem.store.put("acct:" + "a".repeat(32) + ":meta:" + "8".repeat(32), JSON.stringify({
    id: "8".repeat(32), title: "历史残留 A", sync_state: "synced",
  }));

  await lib.action("disconnect");
  const afterDisc = await lib.info();
  assert.equal(afterDisc.connected, false);
  // 所有 acct:* 缓存全部扫清（包括 B 和历史残留 A）
  assert.equal((await mem.store.list({ prefix: "acct:" })).keys.length, 0);
  // 仅本机资料（pureLocal + unsyncedA + unsyncedB）100% 完好
  assert.equal(afterDisc.localCount, 3);
  assert.equal((await lib.api("GET", "/api/item/" + pureLocal.id)).title, "纯本机资料");
  assert.equal((await lib.api("GET", "/api/item/" + unsyncedB.id)).title, "B 离线新收藏");
  // 云端账号 A 和 B 的数据丝毫未动
  assert.deepEqual(await listItems(first.KV), [syncedA.id]);
  assert.deepEqual(await listItems(second.KV), [syncedB.id]);
});

test("untrusted destination, missing credentials, server ID change, 429 cooldown and permanent failure retry", async () => {
  const {store} = memory(), remote = server();
  let now = 10000, fail413 = false, rateLimit = false;
  const transport = async (...args) => {
    if (args[3] && rateLimit) { rateLimit = false; return { status: 429, data: {}, retryAfter: "60" }; }
    if (args[3] && fail413) return { status: 413, data: { error: "too large" } };
    return remote.transport(...args);
  };
  const lib = createLibrary(store, transport, { ...settings, now: () => now });
  for (const endpoint of ["http://example.com", "https://ignored@example.invalid/", "https://example.com/?secret=1"]) {
    await assert.rejects(lib.action("configure", { ...target, endpoint }));
  }
  assert.equal(remote.calls.length, 0);
  await assert.rejects(lib.action("configure", { ...target, token: "not-valid" }));

  await lib.action("configure", target);
  // 429 冷却持久生效
  rateLimit = true;
  const r1 = await save(lib, { title: "限流测试" });
  await lib.uploads.drain();
  assert.equal((await lib.info()).waitMs, 60000);
  now += 60000;
  await lib.uploads.drain();
  assert.equal((await lib.info()).pending, 0);
  assert.deepEqual(await listItems(remote.KV), [r1.id]);

  // 413 永久失败保留内容，可手动重试
  fail413 = true;
  const r2 = await save(lib, { title: "超限重试" });
  await lib.uploads.drain();
  assert.equal((await lib.info()).failed, 1);
  assert.equal((await lib.api("GET", "/api/item/" + r2.id)).content, video.content);
  fail413 = false;
  await lib.action("retry");
  await lib.uploads.drain();
  assert.equal((await lib.info()).failed, 0);
  assert.equal((await listItems(remote.KV)).length, 2);

  // 服务端换 KV (library_id 变化) 拒绝错误确认
  await save(lib, { title: "换库拦截" });
  await remote.KV.put("sync:library_id", "f".repeat(32));
  await lib.uploads.drain();
  assert.equal((await lib.info()).failed, 1);
});

test("GM mode evicts oldest synced account bodies past 20-item LRU cap while preserving pending_create bodies", async () => {
  const {store} = memory(), remote = server();
  let now = 50000;
  const lib = createLibrary(store, remote.transport, { ...settings, gm: true, now: () => now });
  await lib.action("configure", target);
  const cfg = await lib.uploads.config();
  for (let i = 0; i < 23; i++) {
    now += 100;
    await save(lib, { title: `条 ${i}`, content: `正文 ${i}` });
  }
  // 跑完分批上传
  for (let i = 0; i < 5; i++) {
    now += 2500;
    await lib.uploads.drain();
  }
  const bodies = await store.list({ prefix: `acct:${cfg.library}:body:` });
  assert.equal(bodies.keys.length, 20);
  assert.equal((await lib.info()).accountCount, 23);
  assert.equal((await lib.info()).accountCachedCount, 20);
});

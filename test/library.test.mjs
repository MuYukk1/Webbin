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

test("real Worker handler: explicit history, stable IDs, group remapping, redaction and lost response retry",async()=>{
  const {store} = memory(), remote=server();
  let now=0, drop=true;
  const transport=async (...args)=>{
    const result=await remote.transport(...args);
    if (drop && args[2]==="/api/sync/items") {drop=false;throw Error("response lost");}
    return result;
  };
  const opts={...settings,now:()=>now};
  const lib = createLibrary(store,transport,opts);
  await lib.api("POST","/api/groups",{action:"create",name:"备份"});
  const group_id=(await lib.api("GET","/api/groups")).groups[1].id;
  const historical=await save(lib,{group_id});
  await lib.action("configure",target);
  assert.equal((await lib.info()).pending,0);
  assert.ok(!JSON.stringify(await lib.backup()).includes(target.token));
  assert.ok(!JSON.stringify(await lib.info()).includes(target.token));
  await lib.action("auto",{enabled:true});
  const fresh=await save(lib,{kind:"comments",content:"楼中楼"});
  await lib.uploads.drain();
  assert.equal((await lib.info()).pending,1);
  assert.deepEqual(await listItems(remote.KV),[fresh.id]);
  now=5000;
  const restarted=createLibrary(store,transport,opts);
  await restarted.uploads.drain();
  assert.equal((await restarted.info()).uploaded,1);
  await restarted.action("uploadAll");
  await restarted.uploads.drain();
  assert.equal((await restarted.info()).uploaded,2);
  assert.equal((await listItems(remote.KV)).length,2);
  const uploaded=await remote.KV.get("item:"+historical.id,"json");
  assert.equal(uploaded.created_at,historical.created_at);
  assert.equal((await remote.KV.get("groups","json"))[0].id,uploaded.group_id);
  assert.equal(uploaded.kind,"subtitle");
  assert.ok(remote.calls.every(r=>!r.body||!("archive" in r.body.item)));
});

test("pausing, deletion and switching Worker never upload old library jobs to a new target",async()=>{
  const {store}=memory(), first=server(), second=server();
  const lib=createLibrary(store,(...args)=>(args[0]===target.endpoint?first:second).transport(...args),settings);
  await lib.action("configure",target);
  await lib.action("auto",{enabled:true});
  await lib.action("pause");
  const original=await save(lib), deleted=await save(lib);
  await lib.api("DELETE","/api/item/"+deleted.id);
  await lib.uploads.drain();
  assert.equal((await lib.info()).pending,1);
  await lib.action("configure",{...target,endpoint:"https://other.example"});
  assert.equal((await lib.info()).auto,false);
  await lib.uploads.drain();
  assert.equal((await listItems(second.KV)).length,0);
  await lib.action("disconnect");
  assert.equal((await lib.info()).connected,false);
  await lib.action("configure",target);
  await lib.action("resume");
  await lib.uploads.drain();
  assert.deepEqual(await listItems(first.KV),[original.id]);
});

test("untrusted destination, missing credentials and server ID change cannot acknowledge uploads",async()=>{
  const {store}=memory(), remote=server();
  const lib = createLibrary(store,remote.transport,settings);
  for(const endpoint of ["http://example.com","https://ignored@example.invalid/","https://example.com/?secret=1"]){
    await assert.rejects(lib.action("configure",{...target,endpoint}));
  }
  assert.equal(remote.calls.length,0);
  await assert.rejects(lib.action("configure",{...target,token:"not-valid"}));
  await lib.action("configure",target);
  await lib.action("auto",{enabled:true});
  await save(lib);
  await remote.KV.put("sync:library_id","f".repeat(32));
  await lib.uploads.drain();
  assert.equal((await lib.info()).failed,1);
  assert.equal((await lib.info()).uploaded,0);
  assert.equal((await listItems(remote.KV)).length,0);
  assert.equal((await lib.backup()).items.length,1);
});

test("history confirmation only covers the previewed records and the original connection",async()=>{
  const {store}=memory(), remote=server();
  const lib=createLibrary(store,remote.transport,settings);
  const first=await save(lib);
  await lib.action("configure",target);
  const {session,historyIds}=await lib.info();
  assert.deepEqual(historyIds,[first.id]);
  await save(lib);
  await lib.action("uploadAll",{session,ids:historyIds});
  await lib.uploads.drain();
  assert.deepEqual(await listItems(remote.KV),[first.id]);
  assert.equal((await lib.info()).historyIds.length,1);
  await lib.action("configure",target);
  await assert.rejects(lib.action("auto",{enabled:true,session}),/更换连接/);
});

test("permanent failure is bounded, keeps local item and can be retried manually",async()=>{
  const {store}=memory(), remote=server();
  let rejected=true;
  const lib=createLibrary(store,(...args)=>args[3] && rejected ?
    {status:413,data:{error:"too large"}} : remote.transport(...args),settings);
  await lib.action("configure",target);
  await lib.action("auto",{enabled:true});
  const item=await save(lib);
  await lib.uploads.drain();
  assert.equal((await lib.info()).failed,1);
  assert.equal((await lib.api("GET","/api/item/"+item.id)).content,video.content);
  rejected=false;
  await lib.action("retry");
  await lib.uploads.drain();
  assert.equal((await lib.info()).uploaded,1);
  assert.equal((await store.list({prefix:"upload:"})).keys.length,0);
});

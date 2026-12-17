// Synthetic UTF-8 content, with synchronous in-memory GM calls. Does not emulate a browser's injection process.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createLibrary } from "../userscript/src/core/library.js";
import { createGMStore } from "../userscript/src/storage/gm.js";

const records = new Map();
let readBytes = 0, itemReads = 0;
const store = createGMStore({
  keys: () => [...records.keys()],
  get(key, fallback) {
    const raw = records.get(key);
    if (key.includes(".item:")) itemReads++;
    if (raw) readBytes += Buffer.byteLength(raw);
    return raw ?? fallback;
  },
  set: (k,v) => records.set(k,v),
  remove: k => records.delete(k),
});
const lib = createLibrary(store,undefined,{gm:true});
const t = performance.now();
for (let i = 1; i <= 300; ++i) {
  for (const [kind,chars] of [["subtitle",7000],["comments",12900]]) {
    await lib.api("POST","/api/save",{title:"模拟资料 "+i, url:"https://example.net/video/"+i, kind,
      type:"bilibili",content:"测".repeat(chars)});
  }
}
console.log(JSON.stringify({items:600, estimatedBytes:(await lib.info()).bytes, createMs:Math.round(performance.now()-t)}));
async function measure(action, request, expectedReads) {
  const times=[];
  for(let n=0;n<35;n++) {
    itemReads=0; readBytes=0;
    const start = performance.now();
    await request();
    const elapsed = performance.now() - start;
    assert.equal(itemReads,expectedReads,action);
    if(n>=5) times.push(elapsed);
  }
  times.sort((a,b)=>a-b);
  console.log(JSON.stringify({action, readBytes, itemReads, medianMs:+times[15].toFixed(3),p95Ms:+times[28].toFixed(3)}));
}
let row;
await measure("list",async()=>{
  const {items} = await lib.api("GET","/api/items");
  assert.equal(items.length,600);
  row=items.find(it=>it.kind==="comments");
},0);
await measure("detail",()=>lib.api("GET","/api/item/"+row.id),1);
await measure("usage",()=>lib.info(),0);

// Repeatable VM comparison. No disk/network time, browser injection or extension process is measured.
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { runScript } from "./button-pos.domstub.mjs";
const sources = process.argv.slice(2);
if (!sources.length) sources.push("userscript/webbin.user.js");
const builds = sources.map(path => ({ path, source: readFileSync(path, "utf8") }));
for (const count of [0, 600, 3000]) {
  const worker = "https://example.invalid";
  const items = Array.from({length:count}, (_, i) => ({
    id:i.toString(16).padStart(32,"0"), title:"示例视频标题及测试用收藏条目 " + i,
    site:"www.bilibili.com", type:"bilibili", url:"https://www.bilibili.com/video/BV" + i,
    created_at:1700000000000+i, group_id:"default", has_content:true, has_summary:false, status:"pending", archive:null
  }));
  const raw = {worker:JSON.stringify(worker),token:'"test"'};
  if (count) raw.saved_items_cache_v1 = JSON.stringify({worker,items});
  const rows = builds.map(() => []);
  for (let i=0;i<70;i++) {
    for (let j=0;j<builds.length;j++) {
      const k=(i+j)%builds.length, {source}=builds[k];
      const reads=[];
      const start=performance.now();
      const ui=runScript({source, storeBox:{raw}, faithfulStore:true, innerWidth:390, innerHeight:840,
        isMobile:true, onRead:key=>reads.push(key)});
      const ms=performance.now()-start;
      if (!ui.btn) throw Error("launcher missing");
      if(i>=10) rows[k].push({ms,reads:reads.length,bytes:reads.reduce((n,key)=>n+Buffer.byteLength(raw[key]||""),0)});
    }
  }
  for (const [k, timings] of rows.entries()) {
    const times=timings.map(x=>x.ms).sort((a,b)=>a-b);
    console.log(JSON.stringify({build:builds[k].path, count, runs:times.length, reads:timings[0].reads,
      bytes:timings[0].bytes, medianMs:+times[30].toFixed(3), p95Ms:+times[56].toFixed(3)}));
  }
}

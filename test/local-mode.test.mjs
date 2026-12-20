import { test } from "node:test";
import assert from "node:assert/strict";
import { runScript, byText, findAll, click, settle, tabButton } from "./button-pos.domstub.mjs";

test("standalone install: no Worker, same library across sites, lazy startup and restore", async () => {
  const storeBox = {init:{saved_items_cache_v1:{items:[{title:"legacy only"}]}}};
  const reads = [], network = [];
  function site(host, path) {
    const script = runScript({storeBox, faithfulStore:true, innerWidth:390,innerHeight:844,isMobile:true,
      title:"离线资料", href:"https://"+host+path, onRead:k=>reads.push(k)});
    script.env.GM_xmlhttpRequest = r => { network.push(r.url); throw new Error("unexpected request"); };
    return script;
  }
  const page = site("www.bilibili.com","/bangumi/play/ep23");
  assert.ok(page.btn);
  assert.equal(reads.length,3);
  assert.ok(reads.every(k=>["btnX","btnY","btn_size"].includes(k)));
  page.menus[0][1]();
  await settle();
  click(byText(page.docEl,"保存到收集箱","BUTTON"));
  await settle();
  assert.equal(Object.keys(storeBox.raw).filter(k=>k.startsWith("webbin.v1.item:")).length,1);
  reads.length = 0;
  const other = site("example.com","/new");
  assert.ok(reads.every(k=>["btnX","btnY","btn_size"].includes(k)));
  other.menus[0][1]();
  click(tabButton(other.docEl,"已保存"));
  await settle();
  assert.match(other.docEl.textContent,/离线资料/);
  assert.doesNotMatch(other.docEl.textContent,/legacy only/);
  assert.ok(!reads.some(k=>k.includes("item:") || k==="saved_items_cache_v1"));
  click(tabButton(other.docEl,"设置"));
  await settle();
  assert.match(other.docEl.textContent,/本地资料/);
  assert.match(other.docEl.textContent,/导出收藏备份/);
  const [storage] = findAll(other.docEl, el => el.className === "wi-storage-panel");
  assert.equal(storage.tagName, "DETAILS");
  assert.equal(storage.parentElement.className, "wi-local-surface");
  assert.ok(!storage.open);
  assert.match(storage.textContent, /存储与同步/);
  assert.doesNotMatch(other.docEl.textContent, /连接 Cloudflare/);
  storage.open = true;
  storage.fire("toggle");
  assert.match(byText(storage, "连接 Cloudflare", "BUTTON").className, /\bwi-btn\b/);
  assert.ok(findAll(storage, el => el.tagName === "INPUT" && el.getAttribute("aria-label") === "Worker 地址").length === 1);
  assert.ok(findAll(storage, el => el.tagName === "INPUT" && el.getAttribute("aria-label") === "鉴权 Token").length === 1);
  assert.ok(!reads.some(k=>k.includes("item:") || k==="saved_items_cache_v1"));
  assert.deepEqual(network,[]);
});

test("video panel saves subtitles and nested comments separately without a Worker", async () => {
  const page = runScript({storeBox:{},href:"https://www.bilibili.com/video/BV1234567890",title:"测试视频",
    innerWidth:1080,innerHeight:800});
  const calls = [];
  const reply=(rpid,message,rcount=0)=>({rpid,member:{uname:"示例"},content:{message},rcount,ctime:1700000000});
  const fixture = {
    "/x/web-interface/nav":{isLogin:true,wbi_img:{
      img_url:"https://example.com/"+"1".repeat(32)+".png",sub_url:"https://example.com/"+"2".repeat(32)+".png"}},
    "/x/web-interface/view":{aid:23,bvid:"BV1234567890",title:"测试视频",owner:{name:"示例"},pages:[{cid:7,part:"第一集",duration:123}]},
    "/x/player/wbi/v2":{subtitle:{subtitles:[{lan:"zh-CN",subtitle_url:"//example.org/subtitle.json"}]}},
    "/x/v2/reply/main":{replies:[reply(1,"主楼",1)],cursor:{all_count:2,is_end:true}},
    "/x/v2/reply/reply":{replies:[reply(2,"二楼")],page:{count:1}},
  };
  page.env.GM_xmlhttpRequest = request => {
    const {pathname}=new URL(request.url);
    calls.push(pathname);
    const data = pathname==="/subtitle.json" ? {body:[{from:61,content:"保留时间戳"}]} :
      {code:0,data:fixture[pathname]};
    queueMicrotask(()=>request.onload({status:200,responseText:JSON.stringify(data)}));
    return {abort(){}};
  };
  page.menus[0][1]();
  await settle();
  for(const label of ["保存字幕","保存评论"]) {
    click(byText(page.docEl,label,"BUTTON"));
    await settle();
  }
  const items = Object.entries(page.store).filter(([key])=>key.startsWith("webbin.v1.item:")).map(([,v])=>JSON.parse(v));
  assert.equal(items.length,2, page.docEl.textContent.slice(-370));
  assert.match(items.find(r=>r.kind==="subtitle").content,/\[1:01\] 保留时间戳/);
  assert.match(items.find(r=>r.kind==="comments").content,/主楼[\s\S]+二楼/);
  assert.ok(!calls.some(path=>path.startsWith("/api/")));
});

test("legacy worker + token auto-connects unified UI, loads cloud AI settings, and disconnect does not auto-reconnect", async () => {
  const storeBox = { init: { worker: "https://webbin.example.com", token: "legacy-tok" } };
  const calls = [];
  const makePage = () => {
    const page = runScript({
      storeBox, faithfulStore: true, innerWidth: 1080, innerHeight: 800,
      href: "https://example.com/post", title: "测试页",
    });
    page.env.GM_xmlhttpRequest = (req) => {
      const url = new URL(req.url);
      calls.push(url.pathname);
      const reply = (data) => queueMicrotask(() => req.onload({ status: 200, responseText: JSON.stringify(data) }));
      if (url.pathname === "/api/sync/info") reply({ version: 1, library_id: "c".repeat(32) });
      else if (url.pathname === "/api/sync/snapshot") reply({ library_id: "c".repeat(32), server_time: 1, items: [], groups: [], deleted: [] });
      else if (url.pathname === "/api/settings") reply({ api_base: "https://api.example.com/v1", model: "deepseek-test", api_key_masked: "sk-***abcd", configured: true });
      else reply({});
      return { abort() {} };
    };
    return page;
  };

  const p1 = makePage();
  p1.menus[0][1]();
  click(tabButton(p1.docEl, "设置"));
  await settle();
  assert.doesNotMatch(p1.docEl.textContent, /切换到本地收集箱|原云端模式/);
  assert.match(p1.docEl.textContent, /已连云端/);
  assert.ok(calls.includes("/api/sync/info"));

  // 展开 AI 模型折叠区，验证云端 LLM 配置可回显
  const aiDetails = findAll(p1.docEl, el => el.tagName === "DETAILS" && el.textContent.includes("AI 模型"))[0];
  assert.ok(aiDetails);
  aiDetails.open = true;
  aiDetails.fire("toggle");
  await settle();
  assert.ok(calls.includes("/api/settings"));
  assert.match(aiDetails.textContent, /deepseek-test/);

  // 主动断开连接后，清理旧 worker/token 且下次打开不再自动重连
  const [storage] = findAll(p1.docEl, el => el.className === "wi-storage-panel");
  storage.open = true;
  storage.fire("toggle");
  await settle();
  click(byText(storage, "断开连接", "BUTTON"));
  click(byText(storage, "确认断开", "BUTTON"));
  await settle();
  assert.equal(storeBox.raw.worker, undefined);
  assert.equal(storeBox.raw.token, undefined);

  calls.length = 0;
  const p2 = makePage();
  p2.menus[0][1]();
  click(tabButton(p2.docEl, "设置"));
  await settle();
  assert.deepEqual(calls, []);
  assert.match(p2.docEl.textContent, /仅本机/);
});

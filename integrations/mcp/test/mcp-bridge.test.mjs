import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureConfig, loadConfig } from "../config.mjs";
import { startBridgeServer } from "../bridge.mjs";
import { createMcpHandler } from "../server.mjs";
import { createMcpBridgeClient } from "../../../extension/src/mcp-handler.js";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "webbin-mcp-test-"));
}

async function waitFor(fn, ms = 4000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("waitFor timeout");
}

test("bridge enforces auth on HTTP and rejects web origins & bad tokens on WebSocket", async () => {
  const dir = makeTempDir();
  const bridge = await startBridgeServer({ configDir: dir, port: 0 });
  const cfg = bridge.getConfig();
  try {
    // 1. Unauthorized HTTP /health & /rpc rejected with 401
    const r1 = await fetch(`http://127.0.0.1:${bridge.port}/health`);
    assert.equal(r1.status, 401);
    const r2 = await fetch(`http://127.0.0.1:${bridge.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bridge-token": "wrong" },
      body: JSON.stringify({ method: "webbin_status" }),
    });
    assert.equal(r2.status, 401);

    // 2. Authorized /health succeeds
    const r3 = await fetch(`http://127.0.0.1:${bridge.port}/health`, {
      headers: { "x-bridge-token": cfg.pairToken },
    });
    assert.equal(r3.status, 200);
    const health = await r3.json();
    assert.equal(health.ok, true);
    assert.equal(health.extensionConnected, false);

    // 3. Wrong pair token over WebSocket gets auth_error and close 4003
    const badWs = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`);
    const closed = new Promise((resolve) => {
      let gotErr = false;
      badWs.addEventListener("open", () => {
        badWs.send(JSON.stringify({ type: "auth", token: "invalid-token", version: "0.11.0" }));
      });
      badWs.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === "auth_error") gotErr = true;
      });
      badWs.addEventListener("close", (ev) => resolve({ code: ev.code, gotErr }));
    });
    const res = await closed;
    assert.equal(res.gotErr, true);
    assert.equal(res.code, 4003);
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("end-to-end MCP stdio handler + bridge + extension WebSocket: library, bili capture, batch, cloud fallback & revoke", async () => {
  const dir = makeTempDir();
  const cloudItems = [
    {
      id: "a".repeat(32),
      title: "云端技术长文",
      url: "https://cloud.example.com/post",
      site: "cloud.example.com",
      type: "web",
      kind: "web",
      group_id: "default",
      created_at: 100,
      has_content: true,
      summary: "一段摘要",
      content: "甲".repeat(3500) + "乙".repeat(3500),
    },
  ];
  const mockCloudFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/api/groups") {
      return new Response(JSON.stringify({ groups: [{ id: "default", name: "默认", builtin: true }, { id: "g1", name: "技术" }] }), { status: 200 });
    }
    if (u.pathname === "/api/items") {
      return new Response(JSON.stringify({ items: cloudItems }), { status: 200 });
    }
    if (u.pathname === "/api/item/" + "a".repeat(32)) {
      return new Response(JSON.stringify(cloudItems[0]), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  };

  const bridge = await startBridgeServer({ configDir: dir, port: 0, fetchImpl: mockCloudFetch });
  const cfg = bridge.getConfig();

  // Mock chrome.storage.local for extension mcp-handler
  const chromeStore = {};
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) { return { [key]: chromeStore[key] }; },
        async set(obj) { Object.assign(chromeStore, obj); },
      },
    },
  };

  const savedItems = [...cloudItems];
  const biliFixtures = {
    "/x/web-interface/nav": {
      isLogin: true,
      wbi_img: { img_url: "https://i0.hdslb.com/" + "1".repeat(32) + ".png", sub_url: "https://i0.hdslb.com/" + "2".repeat(32) + ".png" },
    },
    "/x/web-interface/view": {
      aid: 99, bvid: "BV1test12345", title: "测试视频标题", owner: { name: "测试UP", mid: 42 },
      duration: 185, cid: 777, pages: [{ cid: 777, part: "第一P", duration: 185 }],
    },
    "/x/player/wbi/v2": {
      subtitle: { subtitles: [{ lan: "zh-CN", subtitle_url: "//sub.example.com/s.json" }] },
    },
    "/x/v2/reply/main": {
      cursor: { all_count: 2, is_end: true },
      replies: [
        {
          rpid: 1, rpid_str: "1", member: { uname: "用户A" }, content: { message: "热评一" },
          like: 120, ctime: 1700000000, rcount: 2,
          replies: [{ rpid: 2, rpid_str: "2", member: { uname: "用户B" }, content: { message: "楼中楼1" }, ctime: 1700000100 }],
        },
      ],
    },
    "/x/v2/reply/reply": {
      page: { count: 2 },
      replies: [
        { rpid: 2, rpid_str: "2", member: { uname: "用户B" }, content: { message: "楼中楼1" }, ctime: 1700000100 },
        { rpid: 3, rpid_str: "3", member: { uname: "用户C" }, content: { message: "楼中楼2" }, ctime: 1700000200 },
      ],
    },
    "/x/space/wbi/arc/search": {
      list: {
        vlist: [
          { bvid: "BV1test12345", aid: 99, title: "视频1", author: "测试UP", created: Math.floor(Date.now() / 1000) - 3600, length: "03:05" },
          { bvid: "BV1test67890", aid: 100, title: "视频2", author: "测试UP", created: Math.floor(Date.now() / 1000) - 7200, length: "04:10" },
        ],
      },
    },
  };

  const extClient = createMcpBridgeClient({
    version: "0.11.0",
    serviceCall: async (req) => {
      if (req.type === "mcp-cloud-creds") {
        return { endpoint: "https://webbin.example.workers.dev", token: "cf-secret-token" };
      }
      if (req.type === "api") {
        if (req.path === "/api/groups") return { groups: [{ id: "default", name: "默认", builtin: true }] };
        if (req.path === "/api/items") return { items: savedItems };
        if (req.path.startsWith("/api/item/")) {
          const id = req.path.slice("/api/item/".length);
          const found = savedItems.find((x) => x.id === id);
          if (!found) throw new Error("not found");
          return found;
        }
        if (req.path === "/api/save") {
          const id = "f".repeat(32);
          const next = { id, ...req.body, created_at: Date.now(), origin: "account" };
          savedItems.push(next);
          return next;
        }
      }
      if (req.type === "web") {
        const u = new URL(req.url);
        if (u.hostname === "sub.example.com") {
          return { status: 200, finalUrl: req.url, responseText: JSON.stringify({ body: [{ from: 12, content: "你好世界" }, { from: 65, content: "第二句字幕" }] }) };
        }
        if (biliFixtures[u.pathname]) {
          return { status: 200, finalUrl: req.url, responseText: JSON.stringify({ code: 0, data: biliFixtures[u.pathname] }) };
        }
        return { status: 200, finalUrl: req.url, responseText: "<html><title>T</title><body><p>Hello</p></body></html>" };
      }
      throw new Error("unexpected serviceCall: " + JSON.stringify(req));
    },
  });

  const handleMcp = createMcpHandler({
    invoke: async (name, args) => {
      const resp = await fetch(`http://127.0.0.1:${bridge.port}/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-token": cfg.pairToken },
        body: JSON.stringify({ method: name, params: args }),
      });
      const data = await resp.json();
      if (!data.ok) throw new Error(data.error);
      return data.result;
    },
  });

  const callTool = async (name, args = {}) => {
    const res = await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const parsed = JSON.parse(res.result.content[0].text);
    return { isError: res.result.isError, data: parsed };
  };

  try {
    // 1. MCP initialize & tools/list
    const init = await handleMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    const list = await handleMcp({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(list.result.tools.length, 14);

    // 2. Connect extension with cloudFallback enabled
    await extClient.updateConfig({ enabled: true, port: bridge.port, pairToken: cfg.pairToken, cloudFallback: true });
    await waitFor(() => extClient.getStatus().state === "connected");
    await waitFor(() => Boolean(loadConfig(dir)?.cloudFallback?.enabled));

    // 3. Status, search_saved, segmented read_saved
    const st = await callTool("webbin_status");
    assert.equal(st.isError, false);
    assert.equal(st.data.extension_connected, true);
    assert.equal(st.data.cloud_fallback_enabled, true);

    const search = await callTool("search_saved", { query: "技术" });
    assert.equal(search.data.total, 1);
    assert.equal(search.data.items[0].id, "a".repeat(32));

    const chunk1 = await callTool("read_saved", { id: "a".repeat(32), cursor: 0, max_chars: 4000 });
    assert.equal(chunk1.data.has_more, true);
    assert.equal(chunk1.data.next_cursor, 4000);
    assert.equal(chunk1.data.content_chunk.length, 4000);
    const chunk2 = await callTool("read_saved", { id: "a".repeat(32), cursor: 4000, max_chars: 4000 });
    assert.equal(chunk2.data.has_more, false);
    assert.equal(chunk2.data.content_chunk.length, 3000);

    // 4. Bilibili single capture: video info, subtitle, comments, list_up_videos
    const vinfo = await callTool("get_video_info", { video: "BV1test12345" });
    assert.equal(vinfo.data.title, "测试视频标题");
    assert.equal(vinfo.data.bilibili_logged_in, true);

    const sub = await callTool("get_subtitle", { video: "BV1test12345" });
    assert.match(sub.data.content_chunk, /\[0:12\] 你好世界/);
    assert.equal(sub.data.saved, null); // default does not save

    const com = await callTool("get_comments", { video: "BV1test12345", max_main: 10, max_replies_per_comment: 1 });
    assert.match(com.data.content_chunk, /热评一/);
    assert.match(com.data.content_chunk, /楼中楼1/);
    assert.doesNotMatch(com.data.content_chunk, /楼中楼2/); // respected max_replies_per_comment=1

    const upList = await callTool("list_up_videos", { up: "https://space.bilibili.com/42", preset: "7d" });
    assert.equal(upList.data.count, 2);

    // 5. Async batch job: start -> poll -> read_batch_results
    const batchStart = await callTool("start_batch", { kind: "up_subtitles", up: "42", preset: "7d", max_videos: 2 });
    assert.ok(batchStart.data.job_id);
    await waitFor(async () => {
      const s = await callTool("get_batch_status", { job_id: batchStart.data.job_id });
      return s.data.status === "completed";
    });
    const batchRes = await callTool("read_batch_results", { job_id: batchStart.data.job_id, offset: 0, limit: 1 });
    assert.equal(batchRes.data.total_results, 2);
    assert.equal(batchRes.data.items.length, 1);
    assert.equal(batchRes.data.has_more, true);

    // 6. Simulate browser close (disconnect without revoke): cloud fallback works for read_saved/search_saved, live capture returns offline error
    await extClient.updateConfig({ enabled: true, port: bridge.port, pairToken: cfg.pairToken, cloudFallback: true });
    // Force close bridge side? Instead create a temporary disconnect by disabling without revoke isn't possible via updateConfig(false) since that revokes;
    // Let's test cloud fallback by calling dispatch directly while extension is disconnected after setting cloudFallback!
    const dir2 = makeTempDir();
    const b2 = await startBridgeServer({ configDir: dir2, port: 0, fetchImpl: mockCloudFetch });
    const cfg2 = b2.getConfig();
    const { saveCloudFallback } = await import("../config.mjs");
    saveCloudFallback({ enabled: true, endpoint: "https://webbin.example.workers.dev", token: "tok" }, dir2);
    try {
      const fbSearch = await b2.dispatch("search_saved", { query: "云端" });
      assert.equal(fbSearch.source, "cloud_fallback");
      assert.equal(fbSearch.total, 1);
      await assert.rejects(() => b2.dispatch("get_subtitle", { video: "BV1test12345" }), /浏览器扩展未连接/);
    } finally {
      await b2.close();
      rmSync(dir2, { recursive: true, force: true });
    }

    // 7. Revoke authorization wipes cloudFallback from ~/.webbin/mcp-bridge.json immediately
    await extClient.revoke();
    await waitFor(() => loadConfig(dir)?.cloudFallback === null);
    const afterRevoke = await callTool("search_saved", { query: "云端" });
    assert.equal(afterRevoke.isError, true);
    assert.match(afterRevoke.data.error, /未开启关浏览器云端只读兜底/);
  } finally {
    delete globalThis.chrome;
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

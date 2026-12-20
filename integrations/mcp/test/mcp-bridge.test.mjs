import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { loadConfig, saveCloudFallback } from "../config.mjs";
import { ensureBridgeRunning, probeBridge, PROTOCOL_VERSION, startBridgeServer, stopBridge } from "../bridge.mjs";
import { createMcpHandler, revokeLocalBridge } from "../server.mjs";
import { createMcpBridgeClient } from "../../../extension/src/mcp-handler.js";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "webbin-mcp-test-"));
}

async function waitFor(fn, ms = 5000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("waitFor timeout");
}

test("bridge enforces auth on HTTP and rejects bad tokens on WebSocket", async () => {
  const dir = makeTempDir();
  const bridge = await startBridgeServer({ configDir: dir, port: 0 });
  const cfg = bridge.getConfig();
  try {
    const r1 = await fetch(`http://127.0.0.1:${bridge.port}/health`);
    assert.equal(r1.status, 401);
    const r2 = await fetch(`http://127.0.0.1:${bridge.port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bridge-token": "wrong" },
      body: JSON.stringify({ method: "webbin_status" }),
    });
    assert.equal(r2.status, 401);

    const r3 = await fetch(`http://127.0.0.1:${bridge.port}/health`, {
      headers: { "x-bridge-token": cfg.pairToken },
    });
    assert.equal(r3.status, 200);
    const health = await r3.json();
    assert.equal(health.ok, true);
    assert.equal(health.extensionConnected, false);

    const badWs = new WebSocket(`ws://127.0.0.1:${bridge.port}/ws`);
    const res = await new Promise((resolve) => {
      let gotErr = false;
      badWs.addEventListener("open", () => {
        badWs.send(JSON.stringify({ type: "auth", token: "invalid-token", version: "0.11.1" }));
      });
      badWs.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.type === "auth_error") gotErr = true;
      });
      badWs.addEventListener("close", (ev) => resolve({ code: ev.code, gotErr }));
    });
    assert.equal(res.gotErr, true);
    assert.equal(res.code, 4003);
  } finally {
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP handler works with NO chrome.storage, respects comment reply budget, supports read_batch_item & cloud summary search", async () => {
  // Explicitly verify mcp-handler never touches chrome.storage (MV3 Offscreen constraint)
  assert.equal(globalThis.chrome, undefined);

  const dir = makeTempDir();
  const longText = "甲".repeat(8000) + "乙".repeat(7500);
  const cloudItems = [
    {
      id: "a".repeat(32),
      title: "普通标题",
      url: "https://cloud.example.com/post",
      site: "cloud.example.com",
      type: "web",
      kind: "web",
      group_id: "default",
      created_at: 100,
      has_content: true,
      has_summary: true,
      summary: "仅存在于摘要中的量子计算关键结论",
      content: longText,
    },
  ];

  // Simulate BOTH a legacy Worker (/api/items without summary + /api/kb/metadata with summary) and upgraded Worker
  let legacyItemsMode = true;
  const mockCloudFetch = async (url) => {
    const u = new URL(url);
    if (u.pathname === "/api/groups") {
      return new Response(JSON.stringify({ groups: [{ id: "default", name: "默认", builtin: true }] }), { status: 200 });
    }
    if (u.pathname === "/api/items") {
      const list = legacyItemsMode
        ? cloudItems.map(({ summary, content, ...rest }) => rest)
        : cloudItems.map(({ content, ...rest }) => rest);
      return new Response(JSON.stringify({ items: list }), { status: 200 });
    }
    if (u.pathname === "/api/kb/metadata") {
      return new Response(JSON.stringify({
        total: 1,
        items: cloudItems.map(({ content, ...rest }) => rest),
        next_cursor: null,
      }), { status: 200 });
    }
    if (u.pathname === "/api/item/" + "a".repeat(32)) {
      return new Response(JSON.stringify(cloudItems[0]), { status: 200 });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  };

  const bridge = await startBridgeServer({ configDir: dir, port: 0, fetchImpl: mockCloudFetch });
  const cfg = bridge.getConfig();

  let subReplyApiCalls = 0;
  const savedItems = [...cloudItems];
  const extClient = createMcpBridgeClient({
    version: "0.11.1",
    serviceCall: async (req, { signal } = {}) => {
      signal?.throwIfAborted?.();
      if (req.type === "mcp-cloud-creds") {
        return { endpoint: "https://webbin.example.workers.dev", token: "cf-secret-token" };
      }
      if (req.type === "api") {
        if (req.path === "/api/groups") return { groups: [{ id: "default", name: "默认", builtin: true }] };
        if (req.path === "/api/items") return { items: savedItems };
        if (req.path.startsWith("/api/item/")) {
          const found = savedItems.find((x) => x.id === req.path.slice("/api/item/".length));
          if (!found) throw new Error("not found");
          return found;
        }
        if (req.path === "/api/save") {
          const next = { id: "f".repeat(32), ...req.body, created_at: Date.now(), origin: "account" };
          savedItems.push(next);
          return next;
        }
      }
      if (req.type === "web") {
        const u = new URL(req.url);
        if (u.hostname === "sub.example.com") {
          // Return >15,000 chars of subtitle so batch truncation & read_batch_item are thoroughly verified
          const body = Array.from({ length: 320 }, (_, i) => ({
            from: i * 5,
            content: `第${String(i + 1).padStart(3, "0")}段长字幕内容_${"字".repeat(42)}`,
          }));
          return { status: 200, finalUrl: req.url, responseText: JSON.stringify({ body }) };
        }
        if (u.pathname === "/x/web-interface/nav") {
          return {
            status: 200, finalUrl: req.url,
            responseText: JSON.stringify({
              code: 0,
              data: {
                isLogin: true,
                wbi_img: { img_url: "https://i0.hdslb.com/" + "1".repeat(32) + ".png", sub_url: "https://i0.hdslb.com/" + "2".repeat(32) + ".png" },
              },
            }),
          };
        }
        if (u.pathname === "/x/web-interface/view") {
          return {
            status: 200, finalUrl: req.url,
            responseText: JSON.stringify({
              code: 0,
              data: {
                aid: 99, bvid: "BV1test12345", title: "测试视频", owner: { name: "UP", mid: 42 },
                duration: 200, cid: 777, pages: [{ cid: 777, part: "P1", duration: 200 }],
              },
            }),
          };
        }
        if (u.pathname === "/x/player/wbi/v2") {
          return {
            status: 200, finalUrl: req.url,
            responseText: JSON.stringify({ code: 0, data: { subtitle: { subtitles: [{ lan: "zh-CN", subtitle_url: "//sub.example.com/s.json" }] } } }),
          };
        }
        if (u.pathname === "/x/v2/reply/main") {
          return {
            status: 200, finalUrl: req.url,
            responseText: JSON.stringify({
              code: 0,
              data: {
                cursor: { all_count: 1, is_end: true },
                replies: [{
                  rpid: 1, rpid_str: "1", member: { uname: "用户A" }, content: { message: "400条楼中楼的热评" },
                  like: 500, ctime: 1700000000, rcount: 400,
                  replies: [
                    { rpid: 2, rpid_str: "2", member: { uname: "楼1" }, content: { message: "内嵌1" }, ctime: 1700000010 },
                    { rpid: 3, rpid_str: "3", member: { uname: "楼2" }, content: { message: "内嵌2" }, ctime: 1700000020 },
                    { rpid: 4, rpid_str: "4", member: { uname: "楼3" }, content: { message: "内嵌3" }, ctime: 1700000030 },
                  ],
                }],
              },
            }),
          };
        }
        if (u.pathname === "/x/v2/reply/reply") {
          subReplyApiCalls++;
          const pn = Number(u.searchParams.get("pn") || 1);
          const ps = Number(u.searchParams.get("ps") || 20);
          const replies = Array.from({ length: ps }, (_, i) => ({
            rpid: pn * 100 + i,
            rpid_str: String(pn * 100 + i),
            member: { uname: `回复${pn}_${i}` },
            content: { message: `内容${pn}_${i}` },
            ctime: 1700000100 + pn * 100 + i,
          }));
          return {
            status: 200, finalUrl: req.url,
            responseText: JSON.stringify({ code: 0, data: { page: { count: 400 }, replies } }),
          };
        }
        if (u.pathname === "/x/space/wbi/arc/search") {
          return {
            status: 200, finalUrl: req.url,
            responseText: JSON.stringify({
              code: 0,
              data: {
                list: {
                  vlist: [
                    { bvid: "BV1test12345", aid: 99, title: "长字幕视频", author: "UP", created: Math.floor(Date.now() / 1000) - 3600, length: "03:20" },
                  ],
                },
              },
            }),
          };
        }
      }
      throw new Error("unexpected serviceCall: " + JSON.stringify(req));
    },
  });

  const handleMcp = createMcpHandler({
    invoke: async (name, args, { callId, signal }) => {
      const resp = await fetch(`http://127.0.0.1:${bridge.port}/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-token": cfg.pairToken },
        body: JSON.stringify({ id: callId, method: name, params: args }),
        signal,
      });
      const data = await resp.json();
      if (!data.ok) throw new Error(data.error);
      return data.result;
    },
    onCancel: async (callId, reason) => {
      await fetch(`http://127.0.0.1:${bridge.port}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-token": cfg.pairToken },
        body: JSON.stringify({ id: callId, reason }),
      });
    },
  });

  const callTool = async (name, args = {}) => {
    const res = await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return { isError: res.result.isError, data: JSON.parse(res.result.content[0].text) };
  };

  try {
    const list = await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(list.result.tools.length, 15); // includes read_batch_item

    await extClient.applyConfig({ enabled: true, port: bridge.port, pairToken: cfg.pairToken, cloudFallback: true });
    await waitFor(() => extClient.getStatus().state === "connected");
    await waitFor(() => Boolean(loadConfig(dir)?.cloudFallback?.enabled));

    // P1 #5: Comment reply budget = 1 when 3 embedded previews exist -> 0 extra /reply/reply requests!
    subReplyApiCalls = 0;
    const com1 = await callTool("get_comments", { video: "BV1test12345", max_main: 10, max_replies_per_comment: 1 });
    assert.equal(subReplyApiCalls, 0);
    assert.match(com1.data.content_chunk, /内嵌1/);
    assert.doesNotMatch(com1.data.content_chunk, /内嵌2/);

    // P1 #5: Comment reply budget = 5 when rcount=400 -> stops after 1 page (NOT 20 pages) and caps to 5 replies!
    subReplyApiCalls = 0;
    const com5 = await callTool("get_comments", { video: "BV1test12345", max_main: 10, max_replies_per_comment: 5 });
    assert.equal(subReplyApiCalls, 1);
    assert.match(com5.data.content_chunk, /含楼中楼 5 条/);
    assert.match(com5.data.content_chunk, /回复1_1/);

    // P2 #6: Batch item >12,000 chars -> read_batch_results flags truncated + index, read_batch_item reads ALL remaining chars!
    const batch = await callTool("start_batch", { kind: "up_subtitles", up: "42", preset: "7d", max_videos: 1, save: false });
    await waitFor(async () => (await callTool("get_batch_status", { job_id: batch.data.job_id })).data.status === "completed");
    const preview = await callTool("read_batch_results", { job_id: batch.data.job_id, offset: 0, limit: 5, max_chars_per_item: 12000 });
    assert.equal(preview.data.items[0].index, 0);
    assert.equal(preview.data.items[0].truncated, true);
    assert.ok(preview.data.items[0].total_chars > 15000);

    let fullRead = "";
    let cursor = 0;
    while (true) {
      const part = await callTool("read_batch_item", { job_id: batch.data.job_id, index: 0, cursor, max_chars: 6000 });
      assert.equal(part.isError, false);
      fullRead += part.data.content_chunk;
      if (!part.data.has_more) break;
      cursor = part.data.next_cursor;
    }
    assert.equal(fullRead.length, preview.data.items[0].total_chars);
    assert.match(fullRead, /第320段长字幕内容/);

    // P2 #7: Cloud fallback searches summary on BOTH legacy /api/items (via /api/kb/metadata) and upgraded /api/items
    const dir2 = makeTempDir();
    const b2 = await startBridgeServer({ configDir: dir2, port: 0, fetchImpl: mockCloudFetch });
    saveCloudFallback({ enabled: true, endpoint: "https://webbin.example.workers.dev", token: "tok" }, dir2);
    try {
      legacyItemsMode = true;
      const legacySearch = await b2.dispatch("search_saved", { query: "量子计算" });
      assert.equal(legacySearch.total, 1);
      assert.match(legacySearch.items[0].summary, /量子计算/);

      legacyItemsMode = false;
      const upgradedSearch = await b2.dispatch("search_saved", { query: "量子计算" });
      assert.equal(upgradedSearch.total, 1);
      assert.match(upgradedSearch.items[0].summary, /量子计算/);
    } finally {
      await b2.close();
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    await extClient.revoke();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1 #2, #3, #4: offline revoke pending-flush, revoke aborts batch writes, and MCP notifications/cancelled aborts in-flight save", async () => {
  const dir = makeTempDir();
  let bridge = await startBridgeServer({ configDir: dir, port: 0 });
  const port = bridge.port;
  const cfg = bridge.getConfig();

  let savedCount = 0;
  let releaseSecondVideo = null;
  let releaseSlowSingle = null;
  let singleFetchAborted = false;
  let revokeConfirmedCallback = false;

  const extClient = createMcpBridgeClient({
    version: "0.11.1",
    onRevokeConfirmed: () => { revokeConfirmedCallback = true; },
    serviceCall: async (req, { signal } = {}) => {
      signal?.throwIfAborted?.();
      if (req.type === "mcp-cloud-creds") {
        return { endpoint: "https://webbin.example.workers.dev", token: "cf-secret-token" };
      }
      if (req.type === "api" && req.path === "/api/save") {
        savedCount++;
        return { id: String(savedCount).padStart(32, "0"), ...req.body, origin: "account" };
      }
      if (req.type === "web") {
        const u = new URL(req.url);
        if (u.pathname === "/x/web-interface/nav") {
          return {
            status: 200, finalUrl: req.url,
            responseText: JSON.stringify({
              code: 0,
              data: { isLogin: true, wbi_img: { img_url: "https://i0.hdslb.com/" + "1".repeat(32) + ".png", sub_url: "https://i0.hdslb.com/" + "2".repeat(32) + ".png" } },
            }),
          };
        }
        if (u.pathname === "/x/web-interface/view") {
          const bvid = u.searchParams.get("bvid");
          if (bvid === "BV1slow00001") {
            await new Promise((resolve, reject) => {
              releaseSlowSingle = resolve;
              signal?.addEventListener("abort", () => { singleFetchAborted = true; reject(new Error("aborted")); }, { once: true });
            });
          }
          if (bvid === "BV1batch0002") {
            await new Promise((resolve, reject) => {
              releaseSecondVideo = resolve;
              signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
          }
          return {
            status: 200, finalUrl: req.url,
            responseText: JSON.stringify({
              code: 0,
              data: { aid: 10, bvid, title: "视频 " + bvid, owner: { name: "UP", mid: 1 }, duration: 60, cid: 1, pages: [{ cid: 1, part: "P1", duration: 60 }] },
            }),
          };
        }
        if (u.pathname === "/x/v2/reply/main") {
          return {
            status: 200, finalUrl: req.url,
            responseText: JSON.stringify({
              code: 0,
              data: { cursor: { all_count: 1 }, replies: [{ rpid: 1, rpid_str: "1", member: { uname: "U" }, content: { message: "评论" }, like: 1, ctime: 1700000000, rcount: 0, replies: [] }] },
            }),
          };
        }
      }
      throw new Error("unexpected call: " + JSON.stringify(req));
    },
  });

  const handleMcp = createMcpHandler({
    invoke: async (name, args, { callId, signal }) => {
      const resp = await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-token": cfg.pairToken },
        body: JSON.stringify({ id: callId, method: name, params: args }),
        signal,
      });
      const data = await resp.json();
      if (!data.ok) throw new Error(data.error);
      return data.result;
    },
    onCancel: async (callId, reason) => {
      await fetch(`http://127.0.0.1:${port}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-token": cfg.pairToken },
        body: JSON.stringify({ id: callId, reason }),
      });
    },
  });

  try {
    await extClient.applyConfig({ enabled: true, port, pairToken: cfg.pairToken, cloudFallback: true });
    await waitFor(() => extClient.getStatus().state === "connected");
    await waitFor(() => Boolean(loadConfig(dir)?.cloudFallback?.enabled));

    // P1 #4: AI sends notifications/cancelled mid-fetch -> aborts extension request & NEVER saves!
    const inflightPromise = handleMcp({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "get_comments", arguments: { video: "BV1slow00001", save: true } },
    });
    await waitFor(() => releaseSlowSingle !== null);
    await handleMcp({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 99, reason: "user aborted" },
    });
    const cancelReply = await inflightPromise;
    assert.equal(cancelReply, null); // Per MCP spec, cancelled request emits no response
    await waitFor(() => singleFetchAborted === true);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(savedCount, 0);

    // P1 #3: Start 2-video batch with save=true -> wait for #1 saved -> revoke -> #2 MUST NOT save!
    const batchResp = await handleMcp({
      jsonrpc: "2.0",
      id: 100,
      method: "tools/call",
      params: { name: "start_batch", arguments: { kind: "video_comments", urls: ["BV1batch0001", "BV1batch0002"], save: true } },
    });
    const jobId = JSON.parse(batchResp.result.content[0].text).job_id;
    await waitFor(() => savedCount === 1 && releaseSecondVideo !== null);
    const revOnline = await extClient.revoke();
    assert.equal(revOnline.confirmed, true);
    assert.equal(loadConfig(dir)?.cloudFallback, null);
    releaseSecondVideo();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(savedCount, 1); // #2 was aborted and NEVER saved!

    // P1 #2: Offline revoke sets pendingRevoke, warns user, and auto-clears cloudFallback as soon as bridge restarts!
    await extClient.applyConfig({ enabled: true, port, pairToken: cfg.pairToken, cloudFallback: true });
    await waitFor(() => extClient.getStatus().state === "connected");
    await waitFor(() => Boolean(loadConfig(dir)?.cloudFallback?.enabled));

    // Stop bridge while extension had cloudFallback enabled
    await bridge.close();
    const revOffline = await extClient.revoke();
    assert.equal(revOffline.confirmed, false);
    assert.ok(revOffline.pendingRevoke);
    assert.equal(extClient.getStatus().state, "pending_revoke");
    assert.equal(Boolean(loadConfig(dir)?.cloudFallback?.enabled), true); // Still on disk while bridge was offline

    // Restart bridge on same port -> extension flushes pendingRevoke automatically!
    bridge = await startBridgeServer({ configDir: dir, port });
    await extClient.applyConfig({ enabled: false, port, pairToken: "", cloudFallback: false, pendingRevoke: revOffline.pendingRevoke });
    await waitFor(() => loadConfig(dir)?.cloudFallback === null);
    assert.equal(revokeConfirmedCallback, true);
    await assert.rejects(() => bridge.dispatch("search_saved", { query: "any" }), /未开启关浏览器云端只读兜底/);
  } finally {
    await extClient.revoke();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI revoke kills live session, slow cloud creds race cannot re-enable fallback, offline fallback-off preserves pairing, and old bridge protocol is rejected", async () => {
  const dir = makeTempDir();
  let bridge = await startBridgeServer({ configDir: dir, port: 0 });
  const port = bridge.port;
  const cfg = bridge.getConfig();

  let releaseSlowCreds = null;
  let cloudClearedCallback = false;
  const extClient = createMcpBridgeClient({
    version: "0.11.1",
    onCloudCleared: () => { cloudClearedCallback = true; },
    serviceCall: async (req) => {
      if (req.type === "mcp-cloud-creds") {
        if (releaseSlowCreds === "wait") {
          await new Promise((r) => { releaseSlowCreds = r; });
        }
        return { endpoint: "https://webbin.example.workers.dev", token: "cf-tok" };
      }
      if (req.type === "api" && req.path === "/api/groups") {
        return { groups: [{ id: "default", name: "默认", builtin: true }] };
      }
      throw new Error("unexpected: " + JSON.stringify(req));
    },
  });

  try {
    // 1. Slow mcp-cloud-creds race: user turns off cloudFallback before slow creds resolve -> bridge MUST stay disabled!
    releaseSlowCreds = "wait";
    await extClient.applyConfig({ enabled: true, port, pairToken: cfg.pairToken, cloudFallback: true });
    await waitFor(() => extClient.getStatus().state === "connected" && typeof releaseSlowCreds === "function");
    const disableRes = await extClient.applyConfig({ enabled: true, port, pairToken: cfg.pairToken, cloudFallback: false });
    assert.equal(disableRes.confirmed, true);
    releaseSlowCreds();
    releaseSlowCreds = null;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(loadConfig(dir)?.cloudFallback, null);

    // 2. Offline uncheck cloudFallback: keeps enabled=true & pairToken, clears cloud on reconnect without losing MCP pairing!
    await extClient.applyConfig({ enabled: true, port, pairToken: cfg.pairToken, cloudFallback: true });
    await waitFor(() => Boolean(loadConfig(dir)?.cloudFallback?.enabled));
    await bridge.close();
    const offFallback = await extClient.applyConfig({ enabled: true, port, pairToken: cfg.pairToken, cloudFallback: false });
    assert.equal(offFallback.confirmed, false);
    assert.equal(offFallback.pendingClearCloud, true);
    assert.equal(offFallback.pendingRevoke, null);
    assert.equal(offFallback.status.enabled, true);
    assert.equal(offFallback.status.hasPairToken, true);

    bridge = await startBridgeServer({ configDir: dir, port });
    await extClient.applyConfig({ enabled: true, port, pairToken: cfg.pairToken, cloudFallback: false, pendingClearCloud: true });
    await waitFor(() => extClient.getStatus().state === "connected" && loadConfig(dir)?.cloudFallback === null);
    assert.equal(cloudClearedCallback, true);
    assert.equal(extClient.getStatus().enabled, true);
    assert.equal(extClient.getStatus().hasPairToken, true);
    const groups = await bridge.dispatch("list_groups");
    assert.equal(groups.source, "extension");

    // 3. CLI revokeLocalBridge() immediately kicks live extension session, clears cloudFallback, and rotates pairToken!
    await extClient.applyConfig({ enabled: true, port, pairToken: cfg.pairToken, cloudFallback: true });
    await waitFor(() => Boolean(loadConfig(dir)?.cloudFallback?.enabled));
    // Ensure config.json records the exact random port used in test
    const { writeFileSync, readFileSync } = await import("node:fs");
    const cfgPath = join(dir, "mcp-bridge.json");
    const rawCfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    writeFileSync(cfgPath, JSON.stringify({ ...rawCfg, port }, null, 2));

    const cliRev = await revokeLocalBridge({ configDir: dir, rotate: true, clearCloud: true });
    assert.equal(cliRev.notified, true);
    assert.notEqual(cliRev.config.pairToken, cfg.pairToken);
    assert.equal(cliRev.config.cloudFallback, null);
    await waitFor(() => extClient.getStatus().state === "auth_error");
    const stAfterCli = await bridge.dispatch("webbin_status");
    assert.equal(stAfterCli.extension_connected, false);
    await assert.rejects(() => bridge.dispatch("list_groups"), /浏览器扩展未连接/);

    // 4. Legacy bridge without protocolVersion >= PROTOCOL_VERSION is refused by ensureBridgeRunning()
    const legacyDir = makeTempDir();
    const legacyServer = http.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") {
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, version: "0.11.0", extensionConnected: false }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: "not found" }));
    });
    await new Promise((r) => legacyServer.listen(0, "127.0.0.1", r));
    const legacyPort = legacyServer.address().port;
    const { ensureConfig } = await import("../config.mjs");
    ensureConfig(legacyDir);
    const lPath = join(legacyDir, "mcp-bridge.json");
    const lRaw = JSON.parse(readFileSync(lPath, "utf8"));
    writeFileSync(lPath, JSON.stringify({ ...lRaw, port: legacyPort }, null, 2));
    try {
      assert.ok(PROTOCOL_VERSION >= 2);
      await assert.rejects(() => ensureBridgeRunning(legacyDir), /检测到旧版 Webbin 桥接进程/);
    } finally {
      legacyServer.closeAllConnections?.();
      await new Promise((r) => legacyServer.close(r));
      rmSync(legacyDir, { recursive: true, force: true });
    }
  } finally {
    await extClient.revoke();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bridge waits briefly for waking extension, auto-exits when idle, and supports stopBridge", async () => {
  const dir = makeTempDir();
  let idleExited = false;
  const bridge = await startBridgeServer({
    configDir: dir,
    port: 0,
    idleTimeoutMs: 280,
    waitForExtensionMs: 2000,
    onIdleExit: () => { idleExited = true; },
  });
  const cfg = bridge.getConfig();
  const extClient = createMcpBridgeClient({
    version: "0.11.3",
    serviceCall: async (req) => {
      if (req.type === "api" && req.path === "/api/groups") return { groups: [{ id: "default", name: "默认" }] };
      throw new Error("unexpected");
    },
  });
  try {
    // Call dispatch BEFORE extension connects; extension connects 120ms later and call succeeds on first try!
    const callPromise = bridge.dispatch("list_groups");
    setTimeout(() => {
      extClient.applyConfig({ enabled: true, port: bridge.port, pairToken: cfg.pairToken, cloudFallback: false });
    }, 120);
    const res = await callPromise;
    assert.equal(res.groups.length, 1);

    // Wait for idle auto-exit (280ms)
    await waitFor(() => idleExited === true, 3000);
    assert.equal(await probeBridge({ ...cfg, port: bridge.port }), null);
  } finally {
    await extClient.revoke();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // Test stopBridge()
  const dir2 = makeTempDir();
  const b2 = await startBridgeServer({ configDir: dir2, port: 0, idleTimeoutMs: 0 });
  const { writeFileSync, readFileSync } = await import("node:fs");
  const cfgPath = join(dir2, "mcp-bridge.json");
  const raw = JSON.parse(readFileSync(cfgPath, "utf8"));
  writeFileSync(cfgPath, JSON.stringify({ ...raw, port: b2.port }, null, 2));
  try {
    const stopped = await stopBridge(dir2);
    assert.equal(stopped, true);
    assert.equal(await probeBridge({ ...raw, port: b2.port }), null);
  } finally {
    await b2.close();
    rmSync(dir2, { recursive: true, force: true });
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  consumeOneTimePairCode,
  createOneTimePairCode,
  DEFAULT_PAIR_TTL_MS,
  loadConfig,
  saveCloudFallback,
} from "../config.mjs";
import { acquireBridgeHost, probeBridge, startBridgeServer } from "../bridge.mjs";
import { createMcpHandler, revokeLocalBridge } from "../server.mjs";
import { createMcpBridgeClient } from "../../../extension/src/mcp-handler.js";

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "webbin-mcp-v12-"));
}

async function waitFor(fn, ms = 5000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("waitFor timeout");
}

test("one-time 8-digit pairing code (5 min TTL, single-use, 5-attempt limit, hash-only on disk)", async () => {
  const dir = makeTempDir();
  try {
    assert.equal(DEFAULT_PAIR_TTL_MS, 5 * 60 * 1000);

    // 1. Code stored only as SHA-256 hash, never plaintext
    const first = createOneTimePairCode(dir);
    assert.match(first.code, /^\d{8}$/);
    assert.match(first.formatted, /^\d{4} \d{4}$/);
    const rawDisk = readFileSync(join(dir, "mcp-bridge.json"), "utf8");
    assert.doesNotMatch(rawDisk, new RegExp(first.code));

    // 2. Generating a new code immediately invalidates the old one
    const second = createOneTimePairCode(dir);
    assert.equal(consumeOneTimePairCode(first.code, dir).ok, false);

    // 3. Five wrong attempts burn the code
    const bad = createOneTimePairCode(dir);
    const wrongCode = bad.code === "00000000" ? "99999999" : "00000000";
    for (let i = 0; i < 4; i++) {
      const r = consumeOneTimePairCode(wrongCode, dir);
      assert.equal(r.ok, false);
      assert.match(r.error, /还可尝试/);
    }
    const fifth = consumeOneTimePairCode(wrongCode, dir);
    assert.equal(fifth.ok, false);
    assert.match(fifth.error, /作废/);
    // Even the real code now fails because attempts hit 0
    assert.equal(consumeOneTimePairCode(bad.code, dir).ok, false);

    // 4. Expired code fails
    const exp = createOneTimePairCode(dir, { ttlMs: -10 });
    const expRes = consumeOneTimePairCode(exp.code, dir);
    assert.equal(expRes.ok, false);
    assert.match(expRes.error, /过期/);

    // 5. Valid code succeeds once, mints deviceToken, and immediately burns the code
    const good = createOneTimePairCode(dir);
    const okRes = consumeOneTimePairCode(good.formatted, dir);
    assert.equal(okRes.ok, true);
    assert.ok(okRes.deviceToken.length >= 64);
    assert.equal(loadConfig(dir).pendingPair, null);
    // Replaying the same code fails!
    assert.equal(consumeOneTimePairCode(good.code, dir).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("WS pairing + auth, comment reply budget, read_batch_item, and cloud summary search", async () => {
  const dir = makeTempDir();
  const bridge = await startBridgeServer({
    configDir: dir,
    port: 0,
    fetchImpl: async (url) => {
      if (url.endsWith("/api/items")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              { id: "a".repeat(32), title: "量子计算笔记", url: "https://example.com/q", site: "example.com", type: "web", kind: "web", group_id: "default", summary: "包含独一无二的纠错码关键摘要词" },
            ],
          }),
        };
      }
      if (url.endsWith("/api/groups")) return { ok: true, status: 200, json: async () => ({ groups: [{ id: "default", name: "默认" }] }) };
      throw new Error("unexpected cloud url: " + url);
    },
  });
  const port = bridge.port;

  let subReplyFetches = 0;
  const savedItems = [
    {
      id: "1".repeat(32),
      title: "本地收藏示例",
      url: "https://example.com/local",
      site: "example.com",
      type: "web",
      kind: "web",
      group_id: "default",
      created_at: 1700000000000,
      summary: "一段本地测试摘要",
      content: "本地正文内容".repeat(300),
    },
  ];
  let persistedCfg = null;
  const longText = "A".repeat(15129);
  const extClient = createMcpBridgeClient({
    version: "0.12.0",
    onPersistConfig: (c) => { persistedCfg = c; },
    serviceCall: async (req) => {
      if (req.type === "api" && req.path === "/api/items") return { items: savedItems };
      if (req.type === "api" && req.path === "/api/item/" + "1".repeat(32)) return savedItems[0];
      if (req.type === "api" && req.path === "/api/groups") return { groups: [{ id: "default", name: "默认" }] };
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
          return {
            status: 200, finalUrl: req.url,
            responseText: JSON.stringify({
              code: 0,
              data: { aid: bvid === "BV1long00001" ? 100 : 99, bvid, title: "评论预算视频", owner: { name: "UP", mid: 1 }, duration: 60, cid: 1, pages: [{ cid: 1, part: "P1", duration: 60 }] },
            }),
          };
        }
        if (u.pathname === "/x/v2/reply/main") {
          const isLong = u.searchParams.get("oid") === "100";
          return {
            status: 200, finalUrl: req.url,
            responseText: JSON.stringify({
              code: 0,
              data: {
                cursor: { all_count: 1 },
                replies: [{
                  rpid: 1001, rpid_str: "1001", member: { uname: "楼主" },
                  content: { message: isLong ? longText : "热评主体" }, like: 999, ctime: 1700000000, rcount: 400,
                  replies: [
                    { rpid: 2001, member: { uname: "回复1" }, content: { message: "预览回复一" }, like: 10, ctime: 1700000001 },
                    { rpid: 2002, member: { uname: "回复2" }, content: { message: "预览回复二" }, like: 8, ctime: 1700000002 },
                  ],
                }],
              },
            }),
          };
        }
        if (u.pathname === "/x/v2/reply/reply") {
          subReplyFetches++;
          return { status: 200, finalUrl: req.url, responseText: JSON.stringify({ code: 0, data: { replies: [] } }) };
        }
        if (u.hostname === "long.example") {
          return {
            status: 200, finalUrl: req.url,
            responseText: `<html><head><title>超长文章</title></head><body><article><h1>超长文章</h1><p>${longText}</p></article></body></html>`,
          };
        }
      }
      throw new Error("unexpected serviceCall: " + JSON.stringify(req));
    },
  });

  try {
    // Health endpoint never leaks credentials
    const h = await probeBridge({ port });
    assert.equal(h.ok, true);
    assert.equal(h.paired, false);
    assert.equal("deviceToken" in h, false);
    assert.equal("pendingPair" in h, false);

    // Pair with one-time 8-digit code!
    const { formatted } = createOneTimePairCode(dir);
    const paired = await extClient.pairWithCode({ port, code: formatted, cloudFallback: false });
    assert.equal(paired.ok, true);
    assert.equal(paired.status.state, "connected");
    assert.ok(persistedCfg?.deviceToken?.length >= 64);

    // Unauthorized HTTP RPC rejected
    const unauth = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bridge-token": "wrong" },
      body: JSON.stringify({ method: "webbin_status" }),
    });
    assert.equal(unauth.status, 401);

    // Comment reply budget: 1 reply requested, 2 inline previews available -> 0 extra /reply/reply requests!
    const comments = await bridge.dispatch("get_comments", { video: "BV1budget001", max_main: 1, include_replies: true, max_replies_per_comment: 1 });
    assert.equal(subReplyFetches, 0);
    assert.match(comments.content_chunk, /预览回复一/);

    // Batch long item + read_batch_item cursor pagination
    const started = await bridge.dispatch("start_batch", { kind: "video_comments", urls: ["BV1long00001"], save: false, max_main_comments: 1 });
    await waitFor(async () => (await bridge.dispatch("get_batch_status", { job_id: started.job_id })).status === "completed");
    const preview = await bridge.dispatch("read_batch_results", { job_id: started.job_id, max_chars_per_item: 12000 });
    assert.equal(preview.items[0].truncated, true);
    const tail = await bridge.dispatch("read_batch_item", { job_id: started.job_id, index: 0, cursor: 12000, max_chars: 5000 });
    assert.ok(tail.content_chunk.length > 3000);
    assert.equal(tail.has_more, false);

    // Cloud fallback summary search (without legacy 20-page backfill)
    saveCloudFallback({ enabled: true, endpoint: "https://worker.example.com", token: "cf-tok" }, dir);
    await extClient.applyConfig({ enabled: false, port, deviceToken: persistedCfg.deviceToken, cloudFallback: false });
    await waitFor(async () => (await bridge.dispatch("webbin_status")).extension_connected === false);
    const cloudHit = await bridge.dispatch("search_saved", { query: "纠错码关键摘要词" });
    assert.equal(cloudHit.source, "cloud_fallback");
    assert.equal(cloudHit.total, 1);
  } finally {
    await extClient.revoke();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1 #1, #2, #3: cancel during connect-wait aborts write, CF switch/disconnect syncs/wipes cloud creds, CLI revoke terminates live session", async () => {
  const dir = makeTempDir();
  const bridge = await startBridgeServer({ configDir: dir, port: 0, waitForExtensionMs: 3000 });
  const port = bridge.port;

  let savedCount = 0;
  let cfCreds = { endpoint: "https://account-a.workers.dev", token: "token-a" };
  let persistedCfg = null;

  const extClient = createMcpBridgeClient({
    version: "0.12.0",
    onPersistConfig: (c) => { persistedCfg = c; },
    serviceCall: async (req) => {
      if (req.type === "mcp-cloud-creds") return cfCreds;
      if (req.type === "api" && req.path === "/api/save") {
        savedCount++;
        return { id: String(savedCount).padStart(32, "0"), ...req.body, origin: "account" };
      }
      if (req.type === "api" && req.path === "/api/groups") return { groups: [{ id: "default", name: "默认" }] };
      throw new Error("unexpected: " + JSON.stringify(req));
    },
  });

  try {
    // Pair first to establish deviceToken, then disconnect to simulate waking extension
    const pair1 = createOneTimePairCode(dir);
    await extClient.pairWithCode({ port, code: pair1.code, cloudFallback: true });
    await waitFor(() => loadConfig(dir).cloudFallback?.endpoint === "https://account-a.workers.dev");

    // P1 #3: Switch CF account A -> B immediately updates bridge cached creds!
    cfCreds = { endpoint: "https://account-b.workers.dev", token: "token-b" };
    await extClient.syncCloudFallback();
    assert.equal(loadConfig(dir).cloudFallback?.endpoint, "https://account-b.workers.dev");
    assert.equal(loadConfig(dir).cloudFallback?.token, "token-b");

    // P1 #3: Disconnect CF immediately wipes cached creds from bridge!
    cfCreds = null;
    await extClient.syncCloudFallback();
    assert.equal(loadConfig(dir).cloudFallback, null);

    // Re-set Account A for revoke test later, then temporarily pause extension for P1 #1 test
    cfCreds = { endpoint: "https://account-a.workers.dev", token: "token-a" };
    await extClient.syncCloudFallback();
    assert.equal(loadConfig(dir).cloudFallback?.endpoint, "https://account-a.workers.dev");

    const savedToken = persistedCfg.deviceToken;
    await extClient.applyConfig({ enabled: false, port, deviceToken: savedToken, cloudFallback: false });
    await waitFor(async () => (await probeBridge({ port })).extensionConnected === false);

    // P1 #1: AI calls save_item while extension is offline (bridge waits up to 3s),
    // AI sends notifications/cancelled during wait, THEN extension reconnects -> MUST NOT SAVE!
    const handleMcp = createMcpHandler({
      invoke: (name, args, { callId, signal }) => bridge.dispatch(name, args, { id: callId, signal }),
      onCancel: (callId, reason) => bridge.cancelExtensionCall(callId, reason),
    });
    const savePromise = handleMcp({
      jsonrpc: "2.0",
      id: 77,
      method: "tools/call",
      params: { name: "save_item", arguments: { url: "https://example.com/cancelled", title: "已取消条目", content: "不应该写入" } },
    });
    await new Promise((r) => setTimeout(r, 60));
    await handleMcp({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 77, reason: "user_cancelled" } });
    // Now extension reconnects right after cancel!
    await extClient.applyConfig({ enabled: true, port, deviceToken: savedToken, cloudFallback: true });
    await waitFor(async () => (await probeBridge({ port })).extensionConnected === true);
    const saveRes = await savePromise;
    assert.equal(saveRes, null);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(savedCount, 0, "Cancelled call during connect-wait must NEVER execute after extension reconnects!");

    // P1 #2: CLI --revoke kills live session, clears deviceToken & cloudFallback
    const raw = JSON.parse(readFileSync(join(dir, "mcp-bridge.json"), "utf8"));
    writeFileSync(join(dir, "mcp-bridge.json"), JSON.stringify({ ...raw, port }, null, 2));
    const rev = await revokeLocalBridge({ configDir: dir });
    assert.equal(rev.notified, true);
    assert.equal(rev.config.deviceToken, null);
    assert.equal(rev.config.cloudFallback, null);
    await waitFor(() => extClient.getStatus().state === "auth_error");
    assert.equal(persistedCfg.deviceToken, "");
  } finally {
    await extClient.revoke();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("single-process acquireBridgeHost: secondary proxies to primary and promotes on primary exit", async () => {
  const dir = makeTempDir();
  const host1 = await acquireBridgeHost({ configDir: dir, port: 0, waitForExtensionMs: 0 });
  assert.equal(host1.isPrimary, true);
  const port = host1.port;

  const host2 = await acquireBridgeHost({ configDir: dir, port, waitForExtensionMs: 0 });
  assert.equal(host2.isPrimary, false);

  const extClient = createMcpBridgeClient({
    version: "0.12.0",
    serviceCall: async (req) => {
      if (req.type === "api" && req.path === "/api/groups") return { groups: [{ id: "default", name: "默认" }] };
      throw new Error("unexpected");
    },
  });

  try {
    const pair = createOneTimePairCode(dir);
    await extClient.pairWithCode({ port, code: pair.code, cloudFallback: false });

    // Secondary MCP client proxies tool call through primary cleanly
    const res2 = await host2.dispatch("list_groups");
    assert.equal(res2.groups.length, 1);

    // Primary exits -> secondary promotes itself to primary on read-only call!
    await host1.close();
    const st = await host2.dispatch("webbin_status");
    assert.equal(host2.isPrimary, true);
    assert.equal(st.paired, true);
  } finally {
    await extClient.revoke();
    await host1.close();
    await host2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review fixes: offline cloud-off + offline revoke flushes on restart, failover never retries writes, re-pair clears old batch jobs, --pair-wait extends on new code", async () => {
  // 1. Offline cloudFallback-off + offline revoke -> pending_revoke -> auto-flushes bridge on restart!
  const dir1 = makeTempDir();
  let bridge1 = await startBridgeServer({ configDir: dir1, port: 0 });
  const port1 = bridge1.port;
  let savedCfg1 = null;
  let cfCreds1 = { endpoint: "https://acct-a.workers.dev", token: "tok-a" };
  const ext1 = createMcpBridgeClient({
    version: "0.12.0",
    onPersistConfig: (c) => { savedCfg1 = c; },
    serviceCall: async (req) => {
      if (req.type === "mcp-cloud-creds") return cfCreds1;
      if (req.type === "web") {
        const u = new URL(req.url);
        if (u.pathname === "/x/web-interface/nav") {
          return { status: 200, finalUrl: req.url, responseText: JSON.stringify({ code: 0, data: { isLogin: true, wbi_img: { img_url: "https://i0.hdslb.com/" + "1".repeat(32) + ".png", sub_url: "https://i0.hdslb.com/" + "2".repeat(32) + ".png" } } }) };
        }
        if (u.pathname === "/x/web-interface/view") {
          return { status: 200, finalUrl: req.url, responseText: JSON.stringify({ code: 0, data: { aid: 1, bvid: "BV1oldjob001", title: "旧任务", owner: { name: "UP", mid: 1 }, duration: 10, cid: 1, pages: [{ cid: 1, part: "P1", duration: 10 }] } }) };
        }
        if (u.pathname === "/x/v2/reply/main") {
          return { status: 200, finalUrl: req.url, responseText: JSON.stringify({ code: 0, data: { cursor: { all_count: 1 }, replies: [{ rpid: 1, rpid_str: "1", member: { uname: "U" }, content: { message: "旧任务敏感正文" }, like: 1, ctime: 1700000000, rcount: 0, replies: [] }] } }) };
        }
      }
      throw new Error("unexpected: " + JSON.stringify(req));
    },
  });

  try {
    const p1 = createOneTimePairCode(dir1);
    await ext1.pairWithCode({ port: port1, code: p1.code, cloudFallback: true });
    await waitFor(() => loadConfig(dir1).cloudFallback?.endpoint === "https://acct-a.workers.dev");
    assert.equal(savedCfg1.cloudSyncedToBridge, true);

    // Run a batch job BEFORE revoke to verify job isolation after revoke + re-pair!
    const job = await bridge1.dispatch("start_batch", { kind: "video_comments", urls: ["BV1oldjob001"], save: false, max_main_comments: 1 });
    await waitFor(async () => (await bridge1.dispatch("get_batch_status", { job_id: job.job_id })).status === "completed");

    // Close bridge (MCP offline), disconnect CF & turn off cloudFallback offline, THEN revoke offline!
    await bridge1.close();
    cfCreds1 = null;
    await ext1.applyConfig({ ...savedCfg1, cloudFallback: false });
    const revOffline = await ext1.revoke();
    assert.equal(revOffline.confirmed, false);
    assert.equal(revOffline.status.state, "pending_revoke");
    assert.ok(savedCfg1.pendingRevoke?.deviceToken);
    // Old cloud creds are still on disk while MCP is offline
    assert.equal(loadConfig(dir1).cloudFallback?.endpoint, "https://acct-a.workers.dev");

    // Restart MCP bridge -> extension auto-flushes pending revoke and wipes cloudFallback + deviceToken!
    bridge1 = await startBridgeServer({ configDir: dir1, port: port1 });
    await waitFor(() => loadConfig(dir1).cloudFallback === null && loadConfig(dir1).deviceToken === null, 5000);
    await waitFor(() => ext1.getStatus().state === "disabled", 5000);
    assert.equal(savedCfg1.pendingRevoke, null);
    assert.equal(savedCfg1.cloudSyncedToBridge, false);

    // Re-pair with a fresh code -> old batch job MUST NOT be readable!
    const p2 = createOneTimePairCode(dir1);
    await ext1.pairWithCode({ port: port1, code: p2.code, cloudFallback: false });
    await assert.rejects(() => bridge1.dispatch("get_batch_status", { job_id: job.job_id }), /未找到批量任务/);
    await assert.rejects(() => bridge1.dispatch("read_batch_item", { job_id: job.job_id, index: 0 }), /未找到批量任务/);
  } finally {
    await ext1.revoke();
    await bridge1.close();
    rmSync(dir1, { recursive: true, force: true });
  }

  // 2. Multi-client failover: secondary promotes on primary death during write, NEVER auto-retries save_item!
  const dir2 = makeTempDir();
  const h1 = await acquireBridgeHost({ configDir: dir2, port: 0, waitForExtensionMs: 0 });
  const port2 = h1.port;
  const h2 = await acquireBridgeHost({ configDir: dir2, port: port2, waitForExtensionMs: 0 });
  let writes = 0;
  let releaseWrite = null;
  const ext2 = createMcpBridgeClient({
    version: "0.12.0",
    serviceCall: async (req) => {
      if (req.type === "api" && req.path === "/api/save") {
        writes++;
        await new Promise((r) => { releaseWrite = r; });
        return { id: String(writes).padStart(32, "0"), ...req.body, origin: "local" };
      }
      throw new Error("unexpected");
    },
  });
  try {
    const p = createOneTimePairCode(dir2);
    await ext2.pairWithCode({ port: port2, code: p.code, cloudFallback: false });
    const writePromise = h2.dispatch("save_item", { url: "https://example.com/once", title: "只写一次", content: "正文" });
    const writeCheck = assert.rejects(() => writePromise, /避免重复保存/);
    await waitFor(() => writes === 1);
    // Kill primary BEFORE response returns to secondary!
    await h1.close();
    releaseWrite?.();
    await writeCheck;
    assert.equal(h2.isPrimary, true);
    assert.equal(writes, 1, "Write call must NOT be auto-retried after failover!");
  } finally {
    await ext2.revoke();
    await h1.close();
    await h2.close();
    rmSync(dir2, { recursive: true, force: true });
  }

  // 3. --pair-wait extends lifetime when a newer code is generated!
  const dir3 = makeTempDir();
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const serverPath = fileURLToPath(new URL("../server.mjs", import.meta.url));
  const testPort = 22000 + Math.floor(Math.random() * 5000);
  createOneTimePairCode(dir3, { ttlMs: 250 });
  const raw3 = JSON.parse(readFileSync(join(dir3, "mcp-bridge.json"), "utf8"));
  writeFileSync(join(dir3, "mcp-bridge.json"), JSON.stringify({ ...raw3, port: testPort }, null, 2));
  const waiter = spawn(process.execPath, [serverPath, "--pair-wait", "250"], {
    stdio: "ignore",
    env: { ...process.env, WEBBIN_MCP_HOME: dir3, WEBBIN_MCP_PORT: String(testPort) },
  });
  try {
    await waitFor(async () => Boolean(await probeBridge({ port: testPort })), 4000);
    // Before original 250ms expires, regenerate a new code valid for 2500ms
    const renewed = createOneTimePairCode(dir3, { ttlMs: 2500 });
    await new Promise((r) => setTimeout(r, 1450));
    // Original 250ms + 1000ms timer has already elapsed, yet listener MUST still be alive for the renewed code!
    assert.ok(await probeBridge({ port: testPort }), "--pair-wait must stay alive for renewed pairing code!");
    const ext3 = createMcpBridgeClient({ version: "0.12.0", serviceCall: async () => ({}) });
    try {
      const res3 = await ext3.pairWithCode({ port: testPort, code: renewed.code, cloudFallback: false });
      assert.equal(res3.ok, true);
    } finally {
      await ext3.revoke();
    }
  } finally {
    try { waiter.kill(); } catch {}
    await new Promise((r) => setTimeout(r, 150));
    rmSync(dir3, { recursive: true, force: true });
  }
});

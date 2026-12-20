#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createOneTimePairCode,
  DEFAULT_PAIR_TTL_MS,
  ensureConfig,
  getConfigPath,
  loadConfig,
  revokeAllAuth,
} from "./config.mjs";
import { acquireBridgeHost, probeBridge, startBridgeServer, VERSION } from "./bridge.mjs";
import { MCP_TOOLS, TOOL_NAMES } from "./tools.mjs";

const SERVER_INFO = { name: "webbin-mcp", version: VERSION };
const SUPPORTED_PROTOCOLS = ["2025-03-26", "2024-11-05"];

export function createMcpHandler({ invoke, onCancel } = {}) {
  const inFlight = new Map();

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return null;
    const { id, method, params } = msg;

    if (id === undefined || id === null) {
      if (method === "notifications/cancelled" && params?.requestId !== undefined && params?.requestId !== null) {
        const key = String(params.requestId);
        const entry = inFlight.get(key);
        if (entry) {
          entry.cancelled = true;
          entry.controller.abort(new Error(String(params.reason || "cancelled")));
          if (onCancel) {
            Promise.resolve(onCancel(entry.callId, String(params.reason || "cancelled"))).catch(() => {});
          }
        }
      }
      return null;
    }

    if (method === "initialize") {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOLS },
      };
    }

    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      if (!TOOL_NAMES.has(name)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `未知工具: ${name}` },
        };
      }
      const key = String(id);
      const callId = randomUUID();
      const controller = new AbortController();
      const entry = { callId, controller, cancelled: false };
      inFlight.set(key, entry);
      try {
        const data = await invoke(name, args, { callId, signal: controller.signal });
        if (entry.cancelled || controller.signal.aborted) return null;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            structuredContent: data,
          },
        };
      } catch (err) {
        if (entry.cancelled || controller.signal.aborted) return null;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: String(err?.message || err) }],
          },
        };
      } finally {
        inFlight.delete(key);
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `不支持的方法: ${method}` },
    };
  };
}

export async function revokeLocalBridge({ configDir } = {}) {
  const prev = loadConfig(configDir) || ensureConfig(configDir);
  let notified = false;
  if (prev.deviceToken) {
    try {
      const resp = await fetch(`http://127.0.0.1:${prev.port}/revoke`, {
        method: "POST",
        headers: { "x-bridge-token": prev.deviceToken },
        signal: AbortSignal.timeout(1500),
      });
      if (resp.ok) notified = true;
    } catch {}
  }
  const latest = revokeAllAuth(configDir);
  return { notified, config: latest };
}

async function ensurePairingListener(port, ttlMs = DEFAULT_PAIR_TTL_MS, configDir) {
  if (await probeBridge({ port })) return false;
  const selfPath = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [selfPath, "--pair-wait", String(ttlMs)], {
    detached: true,
    stdio: "ignore",
    env: {
      ...process.env,
      ...(configDir ? { WEBBIN_MCP_HOME: configDir } : {}),
      WEBBIN_MCP_PORT: String(port),
    },
  });
  child.unref();
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 100));
    if (await probeBridge({ port })) return true;
  }
  return false;
}

async function runCli() {
  const args = process.argv.slice(2);

  if (args.includes("--help") || args.includes("-h")) {
    console.log("webbin-mcp — Webbin 桌面浏览器扩展单进程 MCP 服务（无常驻后台、一次性配对码）");
    console.log("用法:");
    console.log("  npx -y webbin-mcp            以 MCP stdio 模式运行（写入 AI 客户端 mcp.json）");
    console.log("  npx -y webbin-mcp --pair     生成 5 分钟有效的一次性 8 位配对码");
    console.log("  npx -y webbin-mcp --status   查看运行与连接状态（不输出任何凭据）");
    console.log("  npx -y webbin-mcp --revoke   彻底撤销本机授权并清除云端兜底凭据");
    return;
  }

  // 内部一次性配对临时监听：配对完成或最新配对码过期后立刻退出，绝不常驻
  if (args.includes("--pair-wait")) {
    const idx = args.indexOf("--pair-wait");
    const ttlMs = Math.min(DEFAULT_PAIR_TTL_MS + 5000, Math.max(200, Number(args[idx + 1]) || DEFAULT_PAIR_TTL_MS));
    let srv = null;
    let expireTimer = null;
    const shutdown = async () => {
      if (expireTimer) { clearTimeout(expireTimer); expireTimer = null; }
      if (srv) { const s = srv; srv = null; await s.close(); }
      process.exit(0);
    };
    const scheduleExpire = (delayMs) => {
      if (expireTimer) clearTimeout(expireTimer);
      expireTimer = setTimeout(() => {
        const latestExp = Number(loadConfig()?.pendingPair?.expiresAt || 0);
        const remain = latestExp - Date.now();
        if (remain > 0) {
          scheduleExpire(Math.min(DEFAULT_PAIR_TTL_MS + 5000, remain + 1000));
          return;
        }
        shutdown();
      }, Math.max(50, delayMs));
    };
    scheduleExpire(ttlMs + 1000);
    try {
      srv = await startBridgeServer({
        pairingOnly: true,
        onPaired: () => { shutdown(); },
      });
    } catch {
      if (expireTimer) clearTimeout(expireTimer);
      process.exit(0);
    }
    return;
  }

  if (args.includes("--revoke")) {
    const { notified } = await revokeLocalBridge();
    console.log(notified
      ? "已断开扩展连接、撤销设备长期授权并清除本机云端兜底凭据。"
      : "已撤销设备长期授权并清除本机云端兜底凭据。");
    console.log(`配置文件: ${getConfigPath()}`);
    return;
  }

  if (args.includes("--status")) {
    const cfg = ensureConfig();
    const health = await probeBridge(cfg);
    console.log("Webbin 桌面 MCP 状态：");
    console.log(`本机端口: 127.0.0.1:${cfg.port}`);
    console.log(`配对状态: ${cfg.deviceToken ? "已配对" : "未配对"}`);
    console.log(`桥接监听: ${health?.ok ? `运行中 (v${health.version || VERSION})` : "未运行（AI 客户端启动时自动拉起）"}`);
    console.log(`扩展连接: ${health?.extensionConnected ? `已连接 (v${health.extensionVersion || "?"})` : "未连接"}`);
    console.log(`关浏览器云端兜底: ${cfg.cloudFallback?.enabled ? "已开启" : "未开启"}`);
    return;
  }

  if (args.includes("--pair")) {
    const { formatted, port, ttlMs } = createOneTimePairCode();
    await ensurePairingListener(port, ttlMs);
    console.log("Webbin 一次性配对码（5 分钟内有效，使用一次后立即失效）：");
    console.log("");
    console.log(`  ${formatted}`);
    console.log("");
    console.log(`本机端口: ${port}`);
    console.log("请打开任意网页的 Webbin 浮窗面板 →「设置 → 桌面 MCP 桥接」，输入上方 8 位数字并点击「配对并连接」。");
    return;
  }

  // 默认：单进程 Stdio MCP Server（内置 WebSocket 桥接，随 AI 客户端同生共死，零额外后台进程）
  ensureConfig();
  const host = await acquireBridgeHost({ waitForExtensionMs: 5000 });
  const handle = createMcpHandler({
    invoke: (name, toolArgs, { callId, signal }) => host.dispatch(name, toolArgs, { id: callId, signal }),
    onCancel: (callId, reason) => host.cancel(callId, reason),
  });

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (obj) => {
    if (obj) process.stdout.write(JSON.stringify(obj) + "\n");
  };

  let closing = false;
  const cleanup = async () => {
    if (closing) return;
    closing = true;
    await host.close().catch(() => {});
    process.exit(0);
  };

  rl.on("close", cleanup);
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); }
    catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    handle(msg).then(write).catch((err) => {
      if (msg && msg.id !== undefined) {
        write({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err?.message || err) } });
      }
    });
  });
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]).toLowerCase() === realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
  } catch {
    return resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();
  }
}
if (isDirectExecution()) {
  runCli().catch((err) => {
    console.error("[webbin-mcp]", err);
    process.exit(1);
  });
}

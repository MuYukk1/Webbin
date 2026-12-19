#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { clearCloudFallback, ensureConfig, getConfigPath, loadConfig, rotatePairToken } from "./config.mjs";
import { callBridge, cancelBridgeCall, ensureBridgeRunning, probeBridge } from "./bridge.mjs";
import { MCP_TOOLS, TOOL_NAMES } from "./tools.mjs";

const SERVER_INFO = { name: "webbin-mcp", version: "0.11.1" };
const SUPPORTED_PROTOCOLS = ["2025-03-26", "2024-11-05"];

export function createMcpHandler({ invoke, onCancel } = {}) {
  const inFlight = new Map();

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return null;
    const { id, method, params } = msg;

    // Notifications (no id): handle standard MCP cancellation!
    if (id === undefined || id === null) {
      if (method === "notifications/cancelled" && params?.requestId !== undefined && params?.requestId !== null) {
        const key = String(params.requestId);
        const entry = inFlight.get(key);
        if (entry) {
          entry.cancelled = true;
          entry.controller.abort();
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
          error: { code: -32602, message: `未知工具：${name}` },
        };
      }
      const key = String(id);
      const callId = randomUUID();
      const controller = new AbortController();
      const entry = { callId, controller, cancelled: false };
      inFlight.set(key, entry);
      try {
        const result = await invoke(name, args, { callId, signal: controller.signal });
        if (entry.cancelled) return null;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        };
      } catch (err) {
        if (entry.cancelled) return null;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ error: String(err?.message || err) }) }],
            isError: true,
          },
        };
      } finally {
        inFlight.delete(key);
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `不支持的方法：${method}` },
    };
  };
}

export async function revokeLocalBridge({ configDir, rotate = true, clearCloud = true } = {}) {
  const prev = loadConfig(configDir) || ensureConfig(configDir);
  let notified = false;
  try {
    const resp = await fetch(`http://127.0.0.1:${prev.port}/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-bridge-token": prev.pairToken,
      },
      body: JSON.stringify({ rotate, clearCloud }),
      signal: AbortSignal.timeout(2000),
    });
    if (resp.ok) notified = true;
  } catch {}
  if (!notified) {
    if (clearCloud) clearCloudFallback(configDir);
    if (rotate) rotatePairToken(configDir);
  }
  const latest = loadConfig(configDir) || ensureConfig(configDir);
  return { notified, config: latest };
}

async function runCli() {
  const args = process.argv.slice(2);
  if (args.includes("--clear-cloud")) {
    const cfg = clearCloudFallback();
    try {
      await fetch(`http://127.0.0.1:${cfg.port}/clear-cloud`, {
        method: "POST",
        headers: { "x-bridge-token": cfg.pairToken },
        signal: AbortSignal.timeout(1500),
      });
    } catch {}
    console.log("已清除本机 MCP 的 Cloudflare 云端兜底凭据。");
    console.log(`配置文件: ${getConfigPath()}`);
    return;
  }
  if (args.includes("--revoke")) {
    const { config: cfg, notified } = await revokeLocalBridge({ rotate: true, clearCloud: true });
    console.log(notified
      ? "已断开现有扩展连接、清除云端兜底凭据并重置配对码。"
      : "已清除本机云端兜底凭据并重置配对码（旧扩展连接已失效）。");
    console.log(`配置文件: ${getConfigPath()}`);
    console.log(`新配对码: ${cfg.pairToken}`);
    return;
  }
  if (args.includes("--rotate")) {
    const { config: cfg, notified } = await revokeLocalBridge({ rotate: true, clearCloud: false });
    console.log(notified
      ? "已断开旧扩展会话并重置 Webbin 桌面 MCP 配对码（请重新在扩展设置页粘贴并保存）："
      : "已重置 Webbin 桌面 MCP 配对码（请重新在扩展设置页粘贴并保存）：");
    console.log(`端口: ${cfg.port}`);
    console.log(`配对码: ${cfg.pairToken}`);
    console.log(`配置文件: ${getConfigPath()}`);
    return;
  }
  if (args.includes("--pair") || args.includes("--status")) {
    const cfg = await ensureBridgeRunning();
    const health = await probeBridge(cfg);
    console.log("Webbin 桌面 MCP 桥接信息（仅限本机，请勿分享给他人或粘贴到公开对话）：");
    console.log(`地址: ws://127.0.0.1:${cfg.port}/ws`);
    console.log(`端口: ${cfg.port}`);
    console.log(`配对码: ${cfg.pairToken}`);
    console.log(`桥接状态: ${health?.ok ? "运行中" : "未启动"}`);
    console.log(`扩展连接: ${health?.extensionConnected ? `已连接 (v${health.extensionVersion || "?"})` : "未连接"}`);
    console.log(`关浏览器云端兜底: ${health?.cloudFallbackEnabled ? "已开启" : "未开启"}`);
    console.log(`配置文件: ${getConfigPath()}`);
    return;
  }

  // Stdio MCP server mode
  ensureConfig();
  const handle = createMcpHandler({
    invoke: (name, toolArgs, { callId, signal }) => callBridge(name, toolArgs, { id: callId, signal }),
    onCancel: (callId, reason) => cancelBridgeCall(callId, reason),
  });
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (obj) => {
    if (obj) process.stdout.write(JSON.stringify(obj) + "\n");
  };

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

const isMain = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();
if (isMain) {
  runCli().catch((err) => {
    console.error("[webbin-mcp]", err);
    process.exit(1);
  });
}

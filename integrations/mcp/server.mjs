#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clearCloudFallback, ensureConfig, getConfigPath, loadConfig, rotatePairToken } from "./config.mjs";
import { callBridge, cancelBridgeCall, ensureBridgeRunning, probeBridge, stopBridge } from "./bridge.mjs";
import { MCP_TOOLS, TOOL_NAMES } from "./tools.mjs";

const SERVER_INFO = { name: "webbin-mcp", version: "0.11.3" };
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
  if (args.includes("--help") || args.includes("-h")) {
    console.log("webbin-mcp — Webbin 桌面浏览器扩展 MCP 桥接（无密钥、空闲自动退出）");
    console.log("用法:");
    console.log("  npx -y webbin-mcp                 以 MCP stdio 模式运行（写入 AI 客户端 mcp.json）");
    console.log("  npx -y webbin-mcp --pair          查看/生成本机配对码并启动桥接");
    console.log("  npx -y webbin-mcp --status        查看桥接与扩展连接状态");
    console.log("  npx -y webbin-mcp --stop          立即停止本机桥接进程（空闲 10 分钟也会自动退出）");
    console.log("  npx -y webbin-mcp --rotate        断开旧会话并重置配对码");
    console.log("  npx -y webbin-mcp --clear-cloud   清除本机缓存的 Cloudflare 云端兜底凭据");
    console.log("  npx -y webbin-mcp --revoke        断开连接、清除云端凭据并重置配对码");
    return;
  }
  if (args.includes("--stop")) {
    const stopped = await stopBridge();
    console.log(stopped ? "已停止本机 Webbin MCP 桥接进程。" : "当前没有正在运行的 Webbin MCP 桥接进程。");
    return;
  }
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
    console.log("空闲自动退出: 10 分钟无调用自动停止（也可运行 --stop 立即停止）");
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

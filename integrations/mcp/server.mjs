#!/usr/bin/env node
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ensureConfig, getConfigPath, rotatePairToken } from "./config.mjs";
import { callBridge, ensureBridgeRunning, probeBridge } from "./bridge.mjs";
import { MCP_TOOLS, TOOL_NAMES } from "./tools.mjs";

const SERVER_INFO = { name: "webbin-mcp", version: "0.11.0" };
const SUPPORTED_PROTOCOLS = ["2025-03-26", "2024-11-05"];

export function createMcpHandler({ invoke }) {
  return async function handleMessage(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return null;
    const { id, method, params } = msg;

    // Notifications (no id) require no response
    if (id === undefined || id === null) {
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
      try {
        const result = await invoke(name, args);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ error: String(err?.message || err) }) }],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `不支持的方法：${method}` },
    };
  };
}

async function runCli() {
  const args = process.argv.slice(2);
  if (args.includes("--rotate")) {
    const cfg = rotatePairToken();
    console.log("已重置 Webbin 桌面 MCP 配对码（请重新在扩展设置页粘贴并保存）：");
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
    invoke: (name, toolArgs) => callBridge(name, toolArgs),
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

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_PORT = 21891;

export function getConfigDir(overrideDir) {
  return overrideDir || process.env.WEBBIN_MCP_HOME || join(homedir(), ".webbin");
}

export function getConfigPath(overrideDir) {
  return join(getConfigDir(overrideDir), "mcp-bridge.json");
}

function writeAtomic(filePath, data) {
  const dir = filePath.replace(/[\\/][^\\/]+$/, "");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, filePath);
  try { chmodSync(filePath, 0o600); } catch {}
}

export function loadConfig(overrideDir) {
  const path = getConfigPath(overrideDir);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

export function ensureConfig(overrideDir) {
  const path = getConfigPath(overrideDir);
  const existing = loadConfig(overrideDir);
  const envPort = Number(process.env.WEBBIN_MCP_PORT || 0);
  const port = Number.isInteger(envPort) && envPort >= 1024 && envPort <= 65535
    ? envPort
    : (Number.isInteger(existing?.port) && existing.port >= 1024 && existing.port <= 65535 ? existing.port : DEFAULT_PORT);
  if (existing && typeof existing.pairToken === "string" && existing.pairToken.length >= 32) {
    if (existing.port !== port) {
      const updated = { ...existing, port };
      writeAtomic(path, updated);
      return updated;
    }
    return existing;
  }
  const created = {
    version: 1,
    port,
    pairToken: randomBytes(24).toString("hex"),
    cloudFallback: null,
    createdAt: Date.now(),
  };
  writeAtomic(path, created);
  return created;
}

export function rotatePairToken(overrideDir) {
  const cfg = ensureConfig(overrideDir);
  const next = {
    ...cfg,
    pairToken: randomBytes(24).toString("hex"),
    rotatedAt: Date.now(),
  };
  writeAtomic(getConfigPath(overrideDir), next);
  return next;
}

export function saveCloudFallback(fallback, overrideDir) {
  const cfg = ensureConfig(overrideDir);
  if (!fallback || !fallback.enabled) {
    const next = { ...cfg, cloudFallback: null };
    writeAtomic(getConfigPath(overrideDir), next);
    return next;
  }
  const url = new URL(String(fallback.endpoint || "").trim());
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("云端兜底仅接受标准 HTTPS Worker 根地址。");
  }
  const token = String(fallback.token || "").trim();
  if (!token) throw new Error("缺少 Worker 口令。");
  const next = {
    ...cfg,
    cloudFallback: {
      enabled: true,
      endpoint: url.origin,
      token,
      updatedAt: Date.now(),
    },
  };
  writeAtomic(getConfigPath(overrideDir), next);
  return next;
}

export function clearCloudFallback(overrideDir) {
  return saveCloudFallback(null, overrideDir);
}

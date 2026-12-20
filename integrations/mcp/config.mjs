import { createHash, randomBytes, randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { safeEqual } from "./ws.mjs";

export const DEFAULT_PORT = 21891;
export const DEFAULT_PAIR_TTL_MS = 5 * 60 * 1000; // 5 分钟
export const DEFAULT_PAIR_MAX_ATTEMPTS = 5;

export function getConfigDir(overrideDir) {
  return overrideDir || process.env.WEBBIN_MCP_HOME || join(homedir(), ".webbin");
}

export function getConfigPath(overrideDir) {
  return join(getConfigDir(overrideDir), "mcp-bridge.json");
}

function hashCode(code) {
  return createHash("sha256").update(String(code)).digest("hex");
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

  if (existing && existing.version === 2) {
    if (existing.port !== port) {
      const updated = { ...existing, port };
      writeAtomic(path, updated);
      return updated;
    }
    return existing;
  }

  // v0.12.0 破坏性精简：迁移为一次性配对码 + 内部长期 deviceToken（旧版静态 pairToken 作废，需重新配对一次）
  const created = {
    version: 2,
    port,
    deviceToken: null,
    pendingPair: null,
    cloudFallback: null,
    createdAt: Date.now(),
  };
  writeAtomic(path, created);
  return created;
}

export function formatPairCode(code) {
  const digits = String(code || "").replace(/\D+/g, "");
  return digits.length === 8 ? `${digits.slice(0, 4)} ${digits.slice(4)}` : digits;
}

export function createOneTimePairCode(overrideDir, { ttlMs = DEFAULT_PAIR_TTL_MS, maxAttempts = DEFAULT_PAIR_MAX_ATTEMPTS } = {}) {
  const cfg = ensureConfig(overrideDir);
  const code = String(randomInt(0, 100_000_000)).padStart(8, "0");
  const expiresAt = Date.now() + ttlMs;
  const next = {
    ...cfg,
    pendingPair: {
      codeHash: hashCode(code),
      expiresAt,
      attemptsLeft: maxAttempts,
      createdAt: Date.now(),
    },
  };
  writeAtomic(getConfigPath(overrideDir), next);
  return { code, formatted: formatPairCode(code), expiresAt, ttlMs, port: next.port, config: next };
}

export function consumeOneTimePairCode(rawCode, overrideDir) {
  const cfg = ensureConfig(overrideDir);
  const pending = cfg.pendingPair;
  if (!pending || typeof pending.codeHash !== "string") {
    return { ok: false, error: "当前没有待生效的一次性配对码，请运行 npx -y webbin-mcp --pair 生成。" };
  }
  if (Date.now() > Number(pending.expiresAt || 0)) {
    writeAtomic(getConfigPath(overrideDir), { ...cfg, pendingPair: null });
    return { ok: false, error: "配对码已过期（有效期 5 分钟），请重新生成。" };
  }
  const attemptsLeft = Number(pending.attemptsLeft ?? 0);
  if (attemptsLeft <= 0) {
    writeAtomic(getConfigPath(overrideDir), { ...cfg, pendingPair: null });
    return { ok: false, error: "尝试次数过多，配对码已作废，请重新生成。" };
  }

  const digits = String(rawCode || "").replace(/[\s-]+/g, "");
  if (!/^\d{8}$/.test(digits) || !safeEqual(hashCode(digits), pending.codeHash)) {
    const remain = Math.max(0, attemptsLeft - 1);
    const nextPending = remain > 0 ? { ...pending, attemptsLeft: remain } : null;
    writeAtomic(getConfigPath(overrideDir), { ...cfg, pendingPair: nextPending });
    return {
      ok: false,
      error: remain > 0
        ? `配对码不正确，请核对后重试（还可尝试 ${remain} 次）。`
        : "配对码错误次数过多，已作废，请重新生成。",
    };
  }

  const deviceToken = randomBytes(32).toString("hex");
  const next = {
    ...cfg,
    deviceToken,
    pendingPair: null,
    cloudFallback: null,
    pairedAt: Date.now(),
  };
  writeAtomic(getConfigPath(overrideDir), next);
  return { ok: true, deviceToken, config: next };
}

export function revokeAllAuth(overrideDir) {
  const cfg = ensureConfig(overrideDir);
  const next = {
    ...cfg,
    deviceToken: null,
    pendingPair: null,
    cloudFallback: null,
    revokedAt: Date.now(),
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

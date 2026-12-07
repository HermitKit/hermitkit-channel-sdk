import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { resolveStateDir } from "../storage/state-dir.js";
import { logger } from "../util/logger.js";

export const DEFAULT_BASE_URL = "https://hermitkit.weixin.qq.com";
/**
 * HermitKit AppSvr gateway shared with the mini program. History import and
 * session completion and explicit logout use it; other APIs use `baseUrl`.
 */
export const DEFAULT_APP_BASE_URL = "https://hermitkit.weixin.qq.com";

/** Migrate legacy service gateways without changing custom API addresses. */
export function normalizeApiBaseUrl(baseUrl: string | undefined): string {
  return (baseUrl?.trim() || DEFAULT_BASE_URL).replace(
    /^https?:\/\/(?:weclaw|ae)\.weixin\.qq\.com(?=[:/?#]|$)/i,
    DEFAULT_BASE_URL,
  );
}

// ---------------------------------------------------------------------------
// Account ID normalization
// ---------------------------------------------------------------------------

const VALID_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const INVALID_CHARS_RE = /[^a-z0-9_-]+/g;
const LEADING_DASH_RE = /^-+/;
const TRAILING_DASH_RE = /-+$/;
const BLOCKED_OBJECT_KEYS = new Set(["__proto__", "prototype", "constructor"]);

const normalizeAccountIdCache = new Map<string, string>();

function normalizeLowercaseStringOrEmpty(value: string): string {
  return value.trim().toLowerCase();
}

function isBlockedObjectKey(key: string): boolean {
  return BLOCKED_OBJECT_KEYS.has(key);
}

function canonicalizeAccountId(value: string): string {
  const normalized = normalizeLowercaseStringOrEmpty(value);
  if (VALID_ID_RE.test(value)) return normalized;
  return (
    normalized
      .replace(INVALID_CHARS_RE, "-")
      .replace(LEADING_DASH_RE, "")
      .replace(TRAILING_DASH_RE, "")
      .slice(0, 64)
  );
}

/**
 * Normalize a raw iLink bot ID (e.g. "hex@im.bot") to a filesystem-safe
 * key (e.g. "hex-im-bot").
 */
export function normalizeAccountId(value: string | undefined | null): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "default";
  const cached = normalizeAccountIdCache.get(trimmed);
  if (cached) return cached;
  const canonical = canonicalizeAccountId(trimmed);
  const normalized = !canonical || isBlockedObjectKey(canonical) ? "default" : canonical;
  normalizeAccountIdCache.set(trimmed, normalized);
  return normalized;
}
export const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";


// ---------------------------------------------------------------------------
// Account index (persistent list of registered account IDs)
// ---------------------------------------------------------------------------

function resolveHermitKitStateDir(): string {
  return path.join(resolveStateDir(), "hermitkit");
}

function resolveAccountIndexPath(): string {
  return path.join(resolveHermitKitStateDir(), "accounts.json");
}

/** Returns all accountIds registered via QR login. */
export function listIndexedHermitKitAccountIds(): string[] {
  const filePath = resolveAccountIndexPath();
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string" && id.trim() !== "");
  } catch {
    return [];
  }
}

/** Add accountId to the persistent index (no-op if already present). */
export function registerHermitKitAccountId(accountId: string): void {
  const dir = resolveHermitKitStateDir();
  fs.mkdirSync(dir, { recursive: true });

  const existing = listIndexedHermitKitAccountIds();
  if (existing.includes(accountId)) return;

  const updated = [...existing, accountId];
  fs.writeFileSync(resolveAccountIndexPath(), JSON.stringify(updated, null, 2), "utf-8");
}

/** Remove accountId from the persistent index. */
export function unregisterHermitKitAccountId(accountId: string): void {
  const existing = listIndexedHermitKitAccountIds();
  const updated = existing.filter((id) => id !== accountId);
  if (updated.length !== existing.length) {
    fs.writeFileSync(resolveAccountIndexPath(), JSON.stringify(updated, null, 2), "utf-8");
  }
}

/**
 * Remove stale accounts that share the same userId as the newly-bound account.
 * Called after a successful QR login to ensure only the latest account remains
 * for a given linked mini-program user, preventing ambiguous contextToken matches.
 *
 * @param onClearContextTokens callback to clear context tokens for the removed account
 */
export function clearStaleAccountsForUserId(
  currentAccountId: string,
  userId: string,
  onClearContextTokens?: (accountId: string) => void,
): void {
  if (!userId) return;
  const allIds = listIndexedHermitKitAccountIds();
  for (const id of allIds) {
    if (id === currentAccountId) continue;
    const data = loadHermitKitAccount(id);
    if (data?.userId?.trim() === userId) {
      logger.info(`clearStaleAccountsForUserId: removing stale account=${id} (same userId=${userId})`);
      onClearContextTokens?.(id);
      clearHermitKitAccount(id);
      unregisterHermitKitAccountId(id);
    }
  }
}

// ---------------------------------------------------------------------------
// Account store (per-account credential files)
// ---------------------------------------------------------------------------

/** Unified per-account data: token + baseUrl in one file. */
export type HermitKitAccountData = {
  token?: string;
  savedAt?: string;
  baseUrl?: string;
  /** Last linked mini-program user ID from QR login (optional). */
  userId?: string;
};

function resolveAccountsDir(): string {
  return path.join(resolveHermitKitStateDir(), "accounts");
}

function resolveAccountPath(accountId: string): string {
  return path.join(resolveAccountsDir(), `${accountId}.json`);
}

function readAccountFile(filePath: string): HermitKitAccountData | null {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf-8")) as HermitKitAccountData;
    }
  } catch {
    // ignore
  }
  return null;
}

/** Load account data by normalized account ID. */
export function loadHermitKitAccount(accountId: string): HermitKitAccountData | null {
  return readAccountFile(resolveAccountPath(accountId));
}

/**
 * Persist account data after QR login (merges into existing file).
 * - token: overwritten when provided.
 * - baseUrl: stored when non-empty; account resolution falls back to DEFAULT_BASE_URL.
 * - userId: set when `update.userId` is provided; omitted from file when cleared to empty.
 */
export function saveHermitKitAccount(
  accountId: string,
  update: { token?: string; baseUrl?: string; userId?: string },
): void {
  const dir = resolveAccountsDir();
  fs.mkdirSync(dir, { recursive: true });

  const existing = loadHermitKitAccount(accountId) ?? {};

  const token = update.token?.trim() || existing.token;
  const baseUrl = update.baseUrl?.trim() || existing.baseUrl;
  const userId =
    update.userId !== undefined
      ? update.userId.trim() || undefined
      : existing.userId?.trim() || undefined;

  const data: HermitKitAccountData = {
    ...(token ? { token, savedAt: new Date().toISOString() } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(userId ? { userId } : {}),
  };

  const filePath = resolveAccountPath(accountId);
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // best-effort
  }
}

/**
 * Remove all files associated with an account:
 *   - accounts/{accountId}.json                  (credentials)
 *   - accounts/{accountId}.sync.json             (getUpdates sync buf)
 *   - accounts/{accountId}.context-tokens.json   (context tokens on disk)
 *   - allowFrom/{accountId}.json                 (authorized users, if any)
 */
export function clearHermitKitAccount(accountId: string): void {
  const dir = resolveAccountsDir();
  const accountFiles = [
    `${accountId}.json`,
    `${accountId}.sync.json`,
    `${accountId}.context-tokens.json`,
    `${accountId}.device-id`,
  ];
  for (const file of accountFiles) {
    try {
      fs.unlinkSync(path.join(dir, file));
    } catch {
      // ignore if not found
    }
  }
  try {
    fs.unlinkSync(path.join(resolveHermitKitStateDir(), "allowFrom", `${accountId}.json`));
  } catch {
    // ignore if not found
  }
  deviceIdCache.delete(accountId);
}

// ---------------------------------------------------------------------------
// Per-account device_id (stable 16-byte identifier required by stream protocol)
// ---------------------------------------------------------------------------

const deviceIdCache = new Map<string, Buffer>();

function resolveDeviceIdPath(accountId: string): string {
  return path.join(resolveAccountsDir(), `${accountId}.device-id`);
}

/**
 * Get (or create) a stable 16-byte device_id for the given account.
 *
 * Returned as base64 string suitable for direct use in the stream RPC's
 * `device_id` (bytes-as-base64 in JSON).
 *
 * The raw bytes are persisted to `<accounts dir>/<accountId>.device-id` (mode
 * 0600) so the same id survives process restarts. An in-memory cache fronts
 * the disk read for the life of the process.
 *
 * On read error (corrupt file / wrong size / IO failure) the implementation
 * silently regenerates a fresh id and overwrites the file — the protocol does
 * not require historical continuity, only stability within a session.
 */
export function getOrCreateDeviceId(accountId: string): string {
  const cached = deviceIdCache.get(accountId);
  if (cached) return cached.toString("base64");

  const filePath = resolveDeviceIdPath(accountId);
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath);
      if (raw.length === 16) {
        deviceIdCache.set(accountId, raw);
        return raw.toString("base64");
      }
    }
  } catch {
    // fall through to regenerate
  }

  const buf = crypto.randomBytes(16);
  const dir = resolveAccountsDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, buf);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // best-effort; non-POSIX FS may reject chmod
  }
  deviceIdCache.set(accountId, buf);
  return buf.toString("base64");
}

/**
 * Resolve the SDK config file path.
 * Checks HERMITKIT_CONFIG env var, then state dir.
 */
function resolveConfigPath(): string {
  const envPath = process.env.HERMITKIT_CONFIG?.trim();
  if (envPath) return envPath;
  return path.join(resolveStateDir(), "config.json");
}

/**
 * Runtime-configurable values. The client layer sets these via
 * `configureRuntimeDefaults`; protocol modules read them through the loaders
 * below.
 */
export interface HermitKitRuntimeConfig {
  botAgent?: string;
  routeTag?: string | number;
}

let runtimeConfig: HermitKitRuntimeConfig | undefined;

/** Set runtime defaults (botAgent / routeTag) programmatically. */
export function configureRuntimeDefaults(cfg: HermitKitRuntimeConfig | undefined): void {
  runtimeConfig = cfg;
}

/** Cached top-level SDK config section (channel-specific keys live at the root). */
let cachedConfigSection: Record<string, unknown> | null | undefined;

function loadConfigSection(): Record<string, unknown> | null {
  if (cachedConfigSection !== undefined) return cachedConfigSection;
  try {
    const configPath = resolveConfigPath();
    if (!fs.existsSync(configPath)) { cachedConfigSection = null; return null; }
    const raw = fs.readFileSync(configPath, "utf-8");
    const cfg = JSON.parse(raw) as Record<string, unknown>;
    cachedConfigSection = cfg;
    return cfg;
  } catch {
    cachedConfigSection = null;
    return null;
  }
}

/** Read `routeTag` from the SDK config file (or runtime-injected value). */
export function loadConfigRouteTag(accountId?: string): string | undefined {
  if (runtimeConfig?.routeTag !== undefined) {
    return typeof runtimeConfig.routeTag === "number"
      ? String(runtimeConfig.routeTag)
      : runtimeConfig.routeTag.trim() || undefined;
  }
  const section = loadConfigSection();
  if (!section) return undefined;
  if (accountId) {
    const accounts = section.accounts as Record<string, Record<string, unknown>> | undefined;
    const tag = accounts?.[accountId]?.routeTag;
    if (typeof tag === "number") return String(tag);
    if (typeof tag === "string" && tag.trim()) return tag.trim();
  }
  if (typeof section.routeTag === "number") return String(section.routeTag);
  return typeof section.routeTag === "string" && section.routeTag.trim()
    ? section.routeTag.trim()
    : undefined;
}

/**
 * Read `botAgent` from the SDK config file (or runtime-injected value).
 * Returns the raw configured string (caller is responsible for sanitization)
 * or undefined when not set.
 */
export function loadConfigBotAgent(): string | undefined {
  if (runtimeConfig?.botAgent !== undefined) {
    return runtimeConfig.botAgent.trim() || undefined;
  }
  const section = loadConfigSection();
  if (!section) return undefined;
  const value = section.botAgent;
  return typeof value === "string" && value.trim() ? value : undefined;
}

// ---------------------------------------------------------------------------
// Account resolution (merge config + stored credentials)
// ---------------------------------------------------------------------------

export type ResolvedHermitKitAccount = {
  accountId: string;
  baseUrl: string;
  cdnBaseUrl: string;
  token?: string;
  enabled: boolean;
  /** true when a token has been obtained via QR login. */
  configured: boolean;
  name?: string;
};

/** Client-level options used to resolve an account. */
export type HermitKitClientAccountOptions = {
  accountId?: string | null;
  baseUrl?: string;
  cdnBaseUrl?: string;
  name?: string;
  enabled?: boolean;
};

/** List accountIds from the index file (written at QR login). */
export function listHermitKitAccountIds(): string[] {
  return listIndexedHermitKitAccountIds();
}

/**
 * Resolve a channel account by ID, merging client options + stored credentials.
 * When no accountId is given, uses the single registered account (or the
 * "default" key when none is registered but a token exists).
 */
export function resolveHermitKitAccount(
  opts?: HermitKitClientAccountOptions,
): ResolvedHermitKitAccount {
  const raw = opts?.accountId?.trim();
  let id: string;
  if (raw) {
    id = normalizeAccountId(raw);
  } else {
    const indexed = listIndexedHermitKitAccountIds();
    id = indexed[0] ?? "default";
  }

  const accountData = loadHermitKitAccount(id);
  const token = accountData?.token?.trim() || undefined;
  const stateBaseUrl = accountData?.baseUrl?.trim() || "";

  return {
    accountId: id,
    baseUrl: normalizeApiBaseUrl(stateBaseUrl || opts?.baseUrl),
    cdnBaseUrl: opts?.cdnBaseUrl?.trim() || CDN_BASE_URL,
    token,
    enabled: opts?.enabled !== false,
    configured: Boolean(token),
    name: opts?.name?.trim() || undefined,
  };
}

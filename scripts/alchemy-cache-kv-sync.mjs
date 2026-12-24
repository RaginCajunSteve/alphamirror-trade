/**
 * Persist the Alchemy CU caches used by the host-side desk indexer.
 *
 * The desk indexer workflow copies a fixed list of KV keys into DESK_KV_DIR before the run
 * and writes the leaderboard keys back afterwards. The per-wallet transfer cursors
 * (alchemy-xfer-cursor:v1:*) and block timestamp cache (block-ts:v1:*) are separate keys, so
 * this helper pulls them down before a run and pushes changed ones back after it.
 *
 * Modes:
 *   node scripts/alchemy-cache-kv-sync.mjs pull
 *   node scripts/alchemy-cache-kv-sync.mjs push
 *
 * Requires DESK_KV_DIR and Wrangler auth (CLOUDFLARE_API_TOKEN). Cache sync failures are
 * logged and never fail the indexer run: a missing cache only means a full fetch.
 *
 * Pull uses `wrangler kv bulk get` (100 keys per request). Push uses `wrangler kv bulk put`
 * (at most 10,000 keys / ~90 MiB per file). Both spawn one Wrangler process per batch
 * instead of one process per key.
 */
import { spawnSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import path from "path";
import { pathToFileURL } from "url";

export const ALCHEMY_CACHE_PREFIXES = ["alchemy-xfer-cursor:v1:", "block-ts:v1:"];
export const KV_BULK_PUT_MAX_KEYS = 10_000;
export const KV_BULK_GET_MAX_KEYS = 100;
export const KV_BULK_PUT_MAX_BYTES = 90 * 1024 * 1024;
export const BLOCK_TS_TTL_SEC = 180 * 24 * 3600;
export const TRANSFER_CURSOR_TTL_SEC = 30 * 24 * 3600;
export const TEMP_DIR_PREFIX = "alchemy-cache-kv-";

const KV_NAMESPACE = process.env.ALCHEMY_CACHE_KV_NAMESPACE ?? "d17fd1e288ee414c9a1b89db3996a7a6";
const MAX_KEYS_PER_PREFIX = Number(process.env.ALCHEMY_CACHE_SYNC_MAX_KEYS ?? 5000);
const WRANGLER_TIMEOUT_MS = Number(process.env.ALCHEMY_CACHE_WRANGLER_TIMEOUT_MS ?? 180_000);
const SAFE_KEY = /^[A-Za-z0-9:._-]+$/;

function wrangler(args, options = {}) {
  return spawnSync("npx", ["wrangler", ...args], {
    encoding: "utf-8",
    maxBuffer: 256 * 1024 * 1024,
    timeout: WRANGLER_TIMEOUT_MS,
    ...options,
  });
}

export function cacheEntryTtl(name) {
  return name.startsWith("block-ts:v1:") ? BLOCK_TS_TTL_SEC : TRANSFER_CURSOR_TTL_SEC;
}

export function chunkItems(items, size) {
  const chunks = [];
  const limit = Math.max(1, size);
  for (let i = 0; i < items.length; i += limit) chunks.push(items.slice(i, i + limit));
  return chunks;
}

export function chunkBulkPutEntries(entries, maxKeys = KV_BULK_PUT_MAX_KEYS, maxBytes = KV_BULK_PUT_MAX_BYTES) {
  const chunks = [];
  let current = [];
  let bytes = 2;
  const keyLimit = Math.max(1, maxKeys);
  for (const entry of entries) {
    const encoded = Buffer.byteLength(JSON.stringify(entry), "utf8") + (current.length ? 1 : 0);
    if (current.length && (current.length >= keyLimit || bytes + encoded > maxBytes)) {
      chunks.push(current);
      current = [];
      bytes = 2;
    }
    current.push(entry);
    bytes += Buffer.byteLength(JSON.stringify(entry), "utf8") + (current.length > 1 ? 1 : 0);
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export function collectPushEntries(dir) {
  if (!existsSync(dir)) return [];
  const marker = path.join(dir, ".alchemy-cache-pull-marker");
  const markerMtime = existsSync(marker) ? statSync(marker).mtimeMs : null;
  const entries = [];
  for (const name of readdirSync(dir)) {
    if (!ALCHEMY_CACHE_PREFIXES.some((prefix) => name.startsWith(prefix)) || !SAFE_KEY.test(name)) continue;
    const file = path.join(dir, name);
    // Only files written during this run (newer than the marker written by pull).
    if (markerMtime != null && statSync(file).mtimeMs < markerMtime) continue;
    const value = readFileSync(file, "utf8");
    if (!value.length) continue;
    entries.push({ key: name, value, expiration_ttl: cacheEntryTtl(name) });
  }
  return entries;
}

export function parseBulkGetValues(stdout) {
  const text = String(stdout ?? "");
  const start = text.indexOf("{");
  if (start < 0) return {};
  const parsed = JSON.parse(text.slice(start));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out = {};
  for (const [key, raw] of Object.entries(parsed)) {
    if (raw == null) continue;
    if (typeof raw === "string") {
      out[key] = raw;
      continue;
    }
    if (typeof raw === "object" && "value" in raw && raw.value != null) {
      out[key] = typeof raw.value === "string" ? raw.value : JSON.stringify(raw.value);
    }
  }
  return out;
}

function wranglerFailed(result) {
  return !result || result.status !== 0 || result.error;
}

function withTempDir(fn) {
  const dir = mkdtempSync(path.join(tmpdir(), TEMP_DIR_PREFIX));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function listPrefix(prefix, run = wrangler) {
  const r = run(["kv", "key", "list", `--namespace-id=${KV_NAMESPACE}`, "--remote", `--prefix=${prefix}`]);
  if (wranglerFailed(r)) throw new Error(`kv list failed for ${prefix}`);
  const start = r.stdout.indexOf("[");
  const rows = start >= 0 ? JSON.parse(r.stdout.slice(start)) : [];
  return rows.map((row) => row.name).filter((name) => typeof name === "string" && SAFE_KEY.test(name));
}

export function pullCaches(dir, run = wrangler, log = console.log, options = {}) {
  mkdirSync(dir, { recursive: true });
  const getBatch = options.maxKeysPerBatch ?? KV_BULK_GET_MAX_KEYS;
  let pulled = 0;
  for (const prefix of ALCHEMY_CACHE_PREFIXES) {
    let names = [];
    try {
      names = listPrefix(prefix, run).slice(0, MAX_KEYS_PER_PREFIX);
    } catch (err) {
      log(`alchemy-cache pull skipped ${prefix}: ${err.message}`);
      continue;
    }
    if (!names.length) continue;
    for (const batch of chunkItems(names, getBatch)) {
      try {
        const values = withTempDir((tmp) => {
          const file = path.join(tmp, "keys.json");
          writeFileSync(file, JSON.stringify(batch));
          const r = run(["kv", "bulk", "get", file, `--namespace-id=${KV_NAMESPACE}`, "--remote"]);
          if (wranglerFailed(r) || !r.stdout) {
            throw new Error(`kv bulk get failed for ${prefix}`);
          }
          return parseBulkGetValues(r.stdout);
        });
        for (const name of batch) {
          const value = values[name];
          if (typeof value !== "string" || !value.length) continue;
          writeFileSync(path.join(dir, name), value);
          pulled++;
        }
      } catch (err) {
        log(`alchemy-cache pull skipped ${prefix} batch: ${err.message}`);
      }
    }
  }
  return pulled;
}

export function pushCaches(dir, run = wrangler, log = console.log, now = Date.now(), options = {}) {
  void now;
  const entries = collectPushEntries(dir);
  if (!entries.length) return 0;
  const chunks = chunkBulkPutEntries(
    entries,
    options.maxKeysPerBatch ?? KV_BULK_PUT_MAX_KEYS,
    options.maxBytesPerBatch ?? KV_BULK_PUT_MAX_BYTES,
  );
  let pushed = 0;
  for (const chunk of chunks) {
    try {
      withTempDir((tmp) => {
        const file = path.join(tmp, "bulk.json");
        writeFileSync(file, JSON.stringify(chunk));
        const r = run(["kv", "bulk", "put", file, `--namespace-id=${KV_NAMESPACE}`, "--remote"]);
        if (wranglerFailed(r)) {
          log(`alchemy-cache push failed for ${chunk.length} keys`);
          return;
        }
        pushed += chunk.length;
      });
    } catch (err) {
      log(`alchemy-cache push failed for ${chunk.length} keys: ${err.message}`);
    }
  }
  return pushed;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const mode = process.argv[2];
  const dir = process.env.DESK_KV_DIR;
  if (!dir || (mode !== "pull" && mode !== "push")) {
    console.log("usage: DESK_KV_DIR=<dir> node scripts/alchemy-cache-kv-sync.mjs pull|push");
    process.exit(0);
  }
  try {
    if (mode === "pull") {
      const pulled = pullCaches(dir);
      writeFileSync(path.join(dir, ".alchemy-cache-pull-marker"), String(Date.now()));
      console.log(`alchemy-cache pulled ${pulled} keys`);
    } else {
      console.log(`alchemy-cache pushed ${pushCaches(dir)} keys`);
    }
  } catch (err) {
    console.log(`alchemy-cache ${mode} skipped: ${err.message}`);
  }
}

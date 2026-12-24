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
 */
import { spawnSync } from "child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs";
import path from "path";
import { pathToFileURL } from "url";

export const ALCHEMY_CACHE_PREFIXES = ["alchemy-xfer-cursor:v1:", "block-ts:v1:"];
const KV_NAMESPACE = process.env.ALCHEMY_CACHE_KV_NAMESPACE ?? "d17fd1e288ee414c9a1b89db3996a7a6";
const MAX_KEYS_PER_PREFIX = Number(process.env.ALCHEMY_CACHE_SYNC_MAX_KEYS ?? 5000);
const SAFE_KEY = /^[A-Za-z0-9:._-]+$/;

function wrangler(args, options = {}) {
  return spawnSync("npx", ["wrangler", ...args], {
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}

export function listPrefix(prefix, run = wrangler) {
  const r = run(["kv", "key", "list", `--namespace-id=${KV_NAMESPACE}`, "--remote", `--prefix=${prefix}`]);
  if (r.status !== 0) throw new Error(`kv list failed for ${prefix}`);
  const start = r.stdout.indexOf("[");
  const rows = start >= 0 ? JSON.parse(r.stdout.slice(start)) : [];
  return rows.map((row) => row.name).filter((name) => typeof name === "string" && SAFE_KEY.test(name));
}

export function pullCaches(dir, run = wrangler, log = console.log) {
  mkdirSync(dir, { recursive: true });
  let pulled = 0;
  for (const prefix of ALCHEMY_CACHE_PREFIXES) {
    let names = [];
    try {
      names = listPrefix(prefix, run).slice(0, MAX_KEYS_PER_PREFIX);
    } catch (err) {
      log(`alchemy-cache pull skipped ${prefix}: ${err.message}`);
      continue;
    }
    for (const name of names) {
      const r = run(["kv", "key", "get", name, `--namespace-id=${KV_NAMESPACE}`, "--remote"]);
      if (r.status !== 0 || !r.stdout) continue;
      writeFileSync(path.join(dir, name), r.stdout);
      pulled++;
    }
  }
  return pulled;
}

export function pushCaches(dir, run = wrangler, log = console.log, now = Date.now()) {
  if (!existsSync(dir)) return 0;
  let pushed = 0;
  for (const name of readdirSync(dir)) {
    if (!ALCHEMY_CACHE_PREFIXES.some((prefix) => name.startsWith(prefix)) || !SAFE_KEY.test(name)) continue;
    const file = path.join(dir, name);
    // Only files written during this run (newer than the marker written by pull).
    const marker = path.join(dir, ".alchemy-cache-pull-marker");
    if (existsSync(marker) && statSync(file).mtimeMs < statSync(marker).mtimeMs) continue;
    const value = readFileSync(file);
    if (!value.length) continue;
    const ttl = name.startsWith("block-ts:v1:") ? 180 * 24 * 3600 : 30 * 24 * 3600;
    const r = run([
      "kv", "key", "put", name,
      `--namespace-id=${KV_NAMESPACE}`, "--remote",
      `--path=${file}`, `--ttl=${ttl}`,
    ]);
    if (r.status === 0) pushed++;
    else log(`alchemy-cache push failed for one ${name.split(":")[0]} key`);
  }
  void now;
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

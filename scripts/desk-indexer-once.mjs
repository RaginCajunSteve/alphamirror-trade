const realFetch = globalThis.fetch;
let nextAt = 0;
const stats = { calls: 0, retries: 0, limited: {} };
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  let host = "";
  try { host = new URL(url).host; } catch {}
  for (let attempt = 0; ; attempt++) {
    const now = Date.now();
    const wait = Math.max(0, nextAt - now);
    nextAt = Math.max(now, nextAt) + 120;
    if (wait) await new Promise((r) => setTimeout(r, wait));
    stats.calls++;
    const res = await realFetch(input, init);
    if (res.status !== 429 || attempt >= 6) {
      if (res.status === 429) stats.limited[host] = (stats.limited[host] || 0) + 1;
      return res;
    }
    stats.retries++;
    stats.limited[host] = (stats.limited[host] || 0) + 1;
    const backoff = 400 * 2 ** attempt;
    nextAt = Math.max(nextAt, Date.now() + backoff);
    await new Promise((r) => setTimeout(r, backoff));
  }
};
process.on("exit", () => console.log("DESK_FETCH " + JSON.stringify(stats)));

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { runLeaderboardIndexer } from "../workers/leaderboard-indexer.mjs";
import { pullCaches, pushCaches } from "./alchemy-cache-kv-sync.mjs";

const dir = process.env.DESK_KV_DIR;
const kv = {
  async get(key, type) {
    const file = path.join(dir, key);
    if (!existsSync(file)) return null;
    const raw = readFileSync(file, "utf-8");
    return type === "json" ? JSON.parse(raw) : raw;
  },
  async put(key, value) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, key), value);
  },
};
const env = {
  ...process.env,
  INDEXER_LOCAL: "1",
  INDEXER_SCORE_ONLY: "0",
  OPS_COST_BASELINE_LOCKED: "1",
  OPS_SPEND_APPROVED: "indexer-full,indexer-discovery",
  FREE_TIER_SUBREQUEST_LIMIT: "2500",
  FREE_TIER_DAILY_CALL_CAP: "5000",
  INDEXER_WATCH_CHAINS: "ethereum,arbitrum,polygon,unichain,linea,optimism",
};
// Restore Alchemy transfer-cursor and block-timestamp caches saved by the previous run.
const syncAlchemyCaches = Boolean(dir && process.env.CLOUDFLARE_API_TOKEN);
if (syncAlchemyCaches) {
  try {
    console.log(`DESK_ALCHEMY_CACHE pulled ${pullCaches(dir)}`);
  } catch (err) {
    console.log(`DESK_ALCHEMY_CACHE pull skipped: ${err.message}`);
  }
  try {
    writeFileSync(path.join(dir, ".alchemy-cache-pull-marker"), String(Date.now()));
  } catch {}
}
const meta = await runLeaderboardIndexer(kv, env, { bypassCooldown: true });
console.log("DESK_RESULT " + JSON.stringify({
  skipped: meta?.skipped, tripped: meta?.tripped, reason: meta?.reason,
  scoredAt: meta?.scoredAt, evmScoredAt: meta?.evmScoredAt,
  walletsTracked: meta?.walletsTracked, walletsScored: meta?.walletsScored,
  walletsSkipped: meta?.walletsSkipped, eliteCount: meta?.eliteCount,
  indexerMode: meta?.indexerMode,
}));
// Cache push is best-effort and happens after DESK_RESULT so a sync failure still lets
// the workflow upload leaderboard-meta.json / leaderboard-elite.json.
if (syncAlchemyCaches) {
  try {
    console.log(`DESK_ALCHEMY_CACHE pushed ${pushCaches(dir)}`);
  } catch (err) {
    console.log(`DESK_ALCHEMY_CACHE push skipped: ${err.message}`);
  }
}
if (!meta?.scoredAt || meta.skipped || meta.tripped) process.exit(2);

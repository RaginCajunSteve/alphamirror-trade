import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { runLeaderboardIndexer } from "../workers/leaderboard-indexer.mjs";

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
const meta = await runLeaderboardIndexer(kv, env, { bypassCooldown: true });
console.log("DESK_RESULT " + JSON.stringify({
  skipped: meta?.skipped, tripped: meta?.tripped, reason: meta?.reason,
  scoredAt: meta?.scoredAt, evmScoredAt: meta?.evmScoredAt,
  walletsTracked: meta?.walletsTracked, walletsScored: meta?.walletsScored,
  walletsSkipped: meta?.walletsSkipped, eliteCount: meta?.eliteCount,
  indexerMode: meta?.indexerMode,
}));
if (!meta?.scoredAt || meta.skipped || meta.tripped) process.exit(2);

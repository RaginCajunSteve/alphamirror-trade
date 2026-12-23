import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  isRetiredChain,
  stripRetiredChainsFromWallet,
  stripRetiredChainsFromWallets,
} from "../lib/retired-chains.ts";

const networkConfig = readFileSync(new URL("../lib/network-config.ts", import.meta.url), "utf8");
const watchChainsBlock = networkConfig.slice(
  networkConfig.indexOf("export const WATCH_CHAINS"),
  networkConfig.indexOf("export const KEEPER_WATCH_CHAINS"),
);
import {
  stripRetiredCandidate,
  stripRetiredCandidates,
} from "../lib/indexer/shared/retired-chains.mjs";
import { getCachedLeaderboard } from "../lib/indexer/leaderboard-cache.ts";
import { WATCH_CHAINS as INDEXER_WATCH_CHAINS, ETHERSCAN_CHAINS, DISCOVERY_ROUTERS } from "../workers/indexer/routers.mjs";

function wallet(overrides = {}) {
  const address = overrides.address ?? "0x1111111111111111111111111111111111111111";
  return {
    address,
    chainsActive: ["base"],
    scores: {
      "30d": { wallet: address, window: "30d", roi: 1, maxDrawdown: 0.1, riskAdjRoi: 10, winRate: 0.8, avgWinnerGain: 0.2, percentile: 90, tradeCount: 8, volumeUsd: 1000 },
      "90d": { wallet: address, window: "90d", roi: 1, maxDrawdown: 0.1, riskAdjRoi: 10, winRate: 0.8, avgWinnerGain: 0.2, percentile: 90, tradeCount: 8, volumeUsd: 1000 },
      "180d": { wallet: address, window: "180d", roi: 1, maxDrawdown: 0.1, riskAdjRoi: 10, winRate: 0.8, avgWinnerGain: 0.2, percentile: 90, tradeCount: 8, volumeUsd: 1000 },
    },
    strategy: {
      wallet: address,
      archetype: "Trader",
      holdAvgDays: 1,
      mcapPreference: "Mid-cap",
      chainWeights: { ethereum: 0, base: 1, blast: 0 },
      entryPatterns: [],
      confidenceScore: 0.8,
      riskScore: 4,
    },
    equityCurve: { "30d": [], "90d": [], "180d": [] },
    ...overrides,
  };
}

test("Blast is retired from advertised and indexer watch lists", () => {
  assert.equal(watchChainsBlock.includes('"blast"'), false);
  assert.equal(INDEXER_WATCH_CHAINS.includes("blast"), false);
  assert.equal(ETHERSCAN_CHAINS.includes("blast"), false);
  assert.equal("blast" in DISCOVERY_ROUTERS, false);
  assert.equal(isRetiredChain("blast"), true);
  assert.equal(isRetiredChain("BLAST"), true);
  for (const chain of ["optimism", "base", "ethereum", "arbitrum", "polygon", "unichain", "linea", "bsc", "avalanche", "scroll", "solana", "tron", "xrpl"]) {
    assert.equal(watchChainsBlock.includes(`"${chain}"`), true, chain);
  }
});

test("leftover Blast-only leaderboard rows are dropped and mixed rows lose Blast", () => {
  const blastOnly = wallet({
    address: "0x2222222222222222222222222222222222222222",
    chainsActive: ["blast"],
    strategy: { ...wallet().strategy, chainWeights: { blast: 1 } },
  });
  const mixed = wallet({
    address: "0x3333333333333333333333333333333333333333",
    chainsActive: ["base", "blast"],
    strategy: { ...wallet().strategy, chainWeights: { base: 0.7, blast: 0.3 } },
  });
  const kept = wallet();

  assert.equal(stripRetiredChainsFromWallet(blastOnly), null);
  const strippedMixed = stripRetiredChainsFromWallet(mixed);
  assert.deepEqual(strippedMixed.chainsActive, ["base"]);
  assert.equal("blast" in strippedMixed.strategy.chainWeights, false);
  assert.deepEqual(
    stripRetiredChainsFromWallets([blastOnly, mixed, kept]).map((row) => row.address),
    [mixed.address, kept.address],
  );
});

test("leftover Blast candidate rows are dropped on read", () => {
  assert.equal(stripRetiredCandidate({ address: "0xabc", chains: ["blast"] }), null);
  assert.deepEqual(
    stripRetiredCandidate({ address: "0xdef", chains: ["base", "blast"] }).chains,
    ["base"],
  );
  assert.deepEqual(
    stripRetiredCandidates([
      { address: "0x1", chains: ["blast"] },
      { address: "0x2", chains: ["optimism"] },
    ]).map((row) => row.address),
    ["0x2"],
  );
});

test("cached leaderboard reads hide leftover Blast rows", async () => {
  const blastOnly = wallet({
    address: "0x4444444444444444444444444444444444444444",
    chainsActive: ["blast"],
  });
  const kept = wallet();
  const rows = new Map();
  const kv = {
    async get(key) {
      return rows.has(key) ? JSON.parse(rows.get(key)) : null;
    },
    async put(key, value) {
      rows.set(key, value);
    },
  };
  const data = {
    window: "90d",
    source: "indexer-live",
    pipeline: ["kv-rank"],
    enrichedAt: "2026-12-23T00:00:00.000Z",
    scoredAt: "2026-12-23T00:00:00.000Z",
    wallets: [blastOnly, kept],
  };
  rows.set("leaderboard-cache:90d", JSON.stringify({ cachedAt: Date.now(), data }));

  const result = await getCachedLeaderboard("90d", {
    kv,
    compute: async () => data,
  });
  assert.equal(result.status, "hit");
  assert.deepEqual(result.data.wallets.map((row) => row.address), [kept.address]);
});

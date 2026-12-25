// Regenerate with node crates/alphamirror-core/tests/elite.mjs.
import { writeFileSync } from "node:fs";
import * as rules from "../../../workers/indexer/elite-criteria.mjs";

const window = "90d";
function row(address, chainsActive, weights, roi, overrides = {}) {
  return {
    address,
    chainsActive,
    ...(weights && { strategy: { chainWeights: weights, archetype: "test" } }),
    scores: {
      [window]: { tradeCount: 5, volumeUsd: 100, winRate: 0.75, riskAdjRoi: 1, roi, ...overrides },
      "30d": { percentile: 13 },
    },
    label: address,
  };
}
const wallets = [
  row("MIX", ["polygon", "base"], { bsc: 0.5, base: 0.5 }, 1),
  row("mix", ["base"], { base: 1.3 }, 1.00005, { winRate: 0.7505, riskAdjRoi: 0.8 }),
  row("C", ["bsc"], { base: 0.05, bsc: 0.95 }, 0.7, { winRate: 0.74 }),
  row("D", [], { base: 0.051, ethereum: 0.8 }, 0.5),
  row("E", ["polygon", "base"], { bsc: -0.1, polygon: 0 }, 0.4),
  row("F", null, null, 0.4, { riskAdjRoi: 2 }),
  row("G", ["scroll"], null, 0.4),
  row("H", ["scroll"], null, 0.4),
  row("I", ["scroll"], null, 0.4),
  row("J", ["scroll"], null, 0.4),
  row("K", ["base"], null, 9, { tradeCount: 4 }),
  row("L", ["base"], null, 8, { volumeUsd: 99.999 }),
  row("M", ["base"], null, 0),
  row("N", ["base"], null, -1),
];
const checks = wallets.map((w, i) => {
  const next = wallets[(i + 1) % wallets.length];
  const a = w.scores[window], b = next.scores[window];
  return {
    base: rules.qualifiesBase(a),
    elite: rules.qualifiesElite(a),
    leaderboard: rules.qualifiesLeaderboard(a),
    primary: rules.walletPrimaryChain(w),
    boost: rules.leaderboardRankBoost(w),
    metrics: rules.boostedLeaderboardMetrics(a, w),
    eliteDiff: rules.compareEliteScores(a, b),
    roiDiff: rules.compareRoiScores(a, b),
    rankDiff: rules.compareLeaderboardRank(w, a, next, b),
  };
});
const cases = [
  {},
  { size: 1 },
  { size: 8, min: [["base", 2], ["bsc", 2]], max: [["base", 1]] },
  { size: 5, min: [], max: [] },
  { size: 0, min: [], max: [] },
  { count: 1 },
  { count: 0 },
  { window: "180d" },
].map(({ size = rules.TOP_LEADERBOARD_SIZE, min, max, count = wallets.length, window: period = window }) => {
  const input = wallets.slice(0, count);
  const quotas = min && { min: Object.fromEntries(min), max: Object.fromEntries(max) };
  const selected = rules.selectTopWithQuotas(input, period, size, quotas);
  return { size, min, max, count, period, expected: selected.map(w => [
    input.findIndex(v => v.address === w.address), w.scores[period].percentile,
  ]) };
});
writeFileSync(new URL("elite.json", import.meta.url), JSON.stringify({ wallets, checks, cases }, null, 2) + "\n");

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { evmScoredAt, shouldCloudflareSkip, tripToPi17, defaultRunnerState } from "../lib/indexer/shared/failover-state.mjs";

test("status treats indexer scores older than 8 hours as stale", () => {
  const src = readFileSync(new URL("../lib/ops/status.ts", import.meta.url), "utf8");
  assert.ok(src.includes("8 * 60 * 60 * 1000"));
  assert.ok(!src.includes("24 * 60 * 60 * 1000"));
});

test("pi17 discovery success does not make stale leaderboard scores fresh", () => {
  const src = readFileSync(new URL("../app/api/ops/indexer-failover/route.ts", import.meta.url), "utf8");
  assert.ok(src.includes("recordPi17Success"));
  assert.ok(src.includes("if (elite)"));
});

test("pi17 failover decides takeover from EVM score time", () => {
  const src = readFileSync(new URL("../app/api/ops/indexer-failover/route.ts", import.meta.url), "utf8");
  assert.match(src, /const evmScored = evmScoredAt\(meta\);/);
  assert.match(src, /shouldPi17TakeOver\(state, evmScored\)/);
  assert.match(src, /evmScoredAt: evmScored,/);
  assert.doesNotMatch(src, /shouldPi17TakeOver\(state, scoredAt\)/);
});

test("XRPL or TRON merge timestamp does not count as a fresh EVM score", () => {
  const merged = evmScoredAt({
    scoredAt: "2026-12-23T15:45:20.924Z",
    startedAt: "2026-12-22T12:00:56.801Z",
  });
  assert.equal(merged, "2026-12-22T12:00:56.801Z");
  assert.equal(evmScoredAt({
    scoredAt: "2026-12-23T15:45:20.924Z",
    evmScoredAt: "2026-12-23T18:05:00.000Z",
    startedAt: "2026-12-23T18:00:00.000Z",
  }), "2026-12-23T18:05:00.000Z");
});

test("Cloudflare indexer does not skip when pi17 is active but scores are stale", () => {
  const now = new Date("2026-12-23T14:00:00Z");
  const state = tripToPi17(defaultRunnerState(now), "quota", now);
  const fresh = shouldCloudflareSkip(state, now, "2026-12-23T12:00:00Z");
  assert.equal(fresh.skip, true);
  const stale = shouldCloudflareSkip(state, now, "2026-12-22T20:44:00Z");
  assert.equal(stale.skip, false);
  assert.equal(stale.reason, "scores-stale");
});

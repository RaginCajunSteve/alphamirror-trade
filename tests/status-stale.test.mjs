import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { shouldCloudflareSkip, tripToPi17, defaultRunnerState } from "../lib/indexer/shared/failover-state.mjs";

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

test("Cloudflare indexer does not skip when pi17 is active but scores are stale", () => {
  const now = new Date("2026-12-23T14:00:00Z");
  const state = tripToPi17(defaultRunnerState(now), "quota", now);
  const fresh = shouldCloudflareSkip(state, now, "2026-12-23T12:00:00Z");
  assert.equal(fresh.skip, true);
  const stale = shouldCloudflareSkip(state, now, "2026-12-22T20:44:00Z");
  assert.equal(stale.skip, false);
  assert.equal(stale.reason, "scores-stale");
});

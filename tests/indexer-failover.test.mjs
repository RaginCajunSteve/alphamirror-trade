import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import worker, { runLeaderboardIndexer } from "../workers/leaderboard-indexer.mjs";
import {
  KV_FAILOVER_STATE, computeSwitchBackAt, defaultRunnerState, isPaywallError,
  normalizeRunnerState, recordCloudflareSuccess, shouldCloudflareSkip, shouldPi17TakeOver,
  tripToPi17, evmScoredAt, PI17_EVM_STALE_HOURS,
} from "../lib/indexer/shared/failover-state.mjs";

const now = new Date("2026-12-31T09:30:00Z");
const sixHours = "2026-12-31T15:30:00.000Z";
const midnight = "2027-01-01T00:05:00.000Z";
const candidates = "leaderboard-candidates.json";
const meta = "leaderboard-meta.json";
const elite = "leaderboard-elite.json";
const address = "0x" + "Ab".repeat(20);
const seed = { address, chains: ["ethereum"], lastSeen: 5 };

function fixture() {
  const rows = new Map([[candidates, [seed]]]);
  const kv = {
    get: async key => structuredClone(rows.get(key) ?? null),
    put: async (key, value) => rows.set(key, JSON.parse(value)),
    delete: async key => rows.delete(key),
  };
  const env = {
    DATA_KV: kv, INDEXER_SCORE_ONLY: "1", ETHERSCAN_API_KEY: crypto.randomUUID(),
    OPS_COST_BASELINE_LOCKED: "1", OPS_SPEND_APPROVED: "indexer-full,indexer-discovery",
  };
  return {
    kv, env, rows,
    state: () => rows.get(KV_FAILOVER_STATE),
    run: (at = now) => runLeaderboardIndexer(kv, env, { now: at }),
  };
}

const success = () => Response.json({ status: "1", result: [{ timeStamp: "1" }] });

test("UTC reset, paywall classification and takeover threshold", () => {
  for (const message of ["quota", "CU limit", "CPU time exceeded", "rate limit", "payment required"]) {
    assert.ok(isPaywallError(new Error(message)));
  }
  assert.ok(isPaywallError("", 429));
  assert.ok(isPaywallError("", 402));
  assert.equal(isPaywallError("network unavailable", 500), false);
  assert.equal(computeSwitchBackAt(now, "429 daily quota"), midnight);
  assert.equal(computeSwitchBackAt(now, "too many requests"), sixHours);
  const fresh = defaultRunnerState(now);
  assert.equal(shouldPi17TakeOver(fresh, null, now).reason, "cloudflare-no-recent-success");
  assert.equal(shouldPi17TakeOver(fresh, now.toISOString(), now).shouldRun, false);
  const state = recordCloudflareSuccess(fresh, 10, now);
  const staleMs = PI17_EVM_STALE_HOURS * 3600 * 1000;
  assert.equal(PI17_EVM_STALE_HOURS, 8);
  assert.equal(shouldPi17TakeOver(state, null, new Date(+now + staleMs)).shouldRun, false);
  assert.equal(shouldPi17TakeOver(state, null, new Date(+now + staleMs + 1)).shouldRun, true);
  assert.deepEqual(normalizeRunnerState(state, new Date(midnight)).dailyCalls,
    { date: "2027-01-01", count: 0 });
  assert.equal(shouldPi17TakeOver(tripToPi17(state, "quota", now), null, now).shouldRun, true);
});

test("pi17 takes over when EVM scores are stale even if scoredAt was refreshed", () => {
  const staleMs = PI17_EVM_STALE_HOURS * 3600 * 1000;
  const freshScoredAt = now.toISOString();
  const staleEvm = new Date(+now - staleMs - 1).toISOString();
  const boundaryEvm = new Date(+now - staleMs).toISOString();
  const freshEvm = new Date(+now - 60 * 60 * 1000).toISOString();
  const healthy = recordCloudflareSuccess(defaultRunnerState(now), 10, now);

  const merged = {
    scoredAt: freshScoredAt,
    evmScoredAt: staleEvm,
    startedAt: new Date(+now - 2 * 60 * 60 * 1000).toISOString(),
  };
  assert.equal(evmScoredAt(merged), staleEvm);
  assert.equal(shouldPi17TakeOver(healthy, evmScoredAt(merged), now).shouldRun, true);
  assert.equal(shouldPi17TakeOver(healthy, evmScoredAt(merged), now).reason, "cloudflare-stale");

  assert.equal(shouldPi17TakeOver(healthy, freshEvm, now).shouldRun, false);
  assert.equal(shouldPi17TakeOver(healthy, freshEvm, now).reason, "cloudflare-healthy");

  assert.equal(evmScoredAt({ scoredAt: freshScoredAt }), freshScoredAt);
  assert.equal(shouldPi17TakeOver(defaultRunnerState(now), evmScoredAt({ scoredAt: freshScoredAt }), now).shouldRun, false);
  assert.equal(evmScoredAt({ scoredAt: staleEvm }), staleEvm);
  assert.equal(shouldPi17TakeOver(defaultRunnerState(now), evmScoredAt({ scoredAt: staleEvm }), now).shouldRun, true);
  assert.equal(evmScoredAt({ scoredAt: freshScoredAt, evmScoredAt: null }), freshScoredAt);
  assert.equal(evmScoredAt(null), null);
  assert.equal(shouldPi17TakeOver(defaultRunnerState(now), evmScoredAt(null), now).reason, "cloudflare-no-recent-success");

  assert.equal(shouldPi17TakeOver(healthy, boundaryEvm, now).shouldRun, false);
  assert.equal(shouldPi17TakeOver(healthy, staleEvm, now).shouldRun, true);

  const xrplMergeWithoutEvmField = {
    scoredAt: freshScoredAt,
    startedAt: new Date(+now - 10 * 60 * 60 * 1000).toISOString(),
  };
  assert.equal(evmScoredAt(xrplMergeWithoutEvmField), xrplMergeWithoutEvmField.startedAt);
  assert.equal(shouldPi17TakeOver(healthy, evmScoredAt(xrplMergeWithoutEvmField), now).shouldRun, true);
});

test("success records calls and timestamp", async t => {
  const f = fixture();
  t.mock.method(globalThis, "fetch", success);
  f.rows.set(KV_FAILOVER_STATE, recordCloudflareSuccess(defaultRunnerState(now), 7, now));
  const result = await f.run();
  assert.equal(result.walletsTracked, 1);
  assert.equal(f.state().dailyCalls.count, 8);
  assert.equal(f.state().activeRunner, "cloudflare");
  assert.equal(f.state().lastCloudflareSuccessAt, now.toISOString());
});

test("429 stops scoring, cooldown makes zero requests, failed probe extends and success restores", async t => {
  const f = fixture();
  const fetch = t.mock.method(globalThis, "fetch", () => new Response(null, { status: 429 }));
  f.rows.set(candidates, [seed, { ...seed, address: "0x" + "e".repeat(40) }]);
  f.rows.set(meta, { scoredAt: "previous" });
  assert.equal((await f.run()).switchBackAt, sixHours);
  assert.equal(f.state().dailyCalls.count, 1);
  assert.equal(f.rows.get(meta).scoredAt, "previous");
  assert.equal((await f.run()).skipped, true);
  assert.equal(fetch.mock.callCount(), 1);
  assert.ok(shouldCloudflareSkip(f.state(), new Date(sixHours)).probe);
  const retry = await f.run(new Date(sixHours));
  assert.equal(retry.activeRunner, "pi17");
  assert.equal(retry.switchBackAt, "2026-12-31T21:30:00.000Z");
  fetch.mock.mockImplementation(success);
  await f.run(new Date(retry.switchBackAt));
  assert.equal(f.state().activeRunner, "cloudflare");
  assert.equal(f.state().switchBackAt, null);
  assert.equal(f.state().dailyCalls.count, 4);
});

test("full discovery stops on HTTP 402, quota response or per-run cap", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => new Response(null, { status: 402 }));
  for (const reason of ["payment-required-402", "quota", "subrequest-limit"]) {
    const f = fixture();
    f.env.INDEXER_SCORE_ONLY = "0";
    f.rows.set(meta, { scoredAt: now.toISOString() });
    if (reason === "quota") fetch.mock.mockImplementation(() =>
      Response.json({ status: "0", message: "NOTOK", result: "monthly quota exceeded" }));
    if (reason === "subrequest-limit") {
      f.env.FREE_TIER_SUBREQUEST_LIMIT = "1";
      fetch.mock.mockImplementation((_url, options) => {
        const body = options?.body ? JSON.parse(options.body) : {};
        if (body.method === "eth_getCode") return Response.json({ result: "0x" + "60".repeat(5000) });
        return Response.json({ result: [] });
      });
    }
    assert.deepEqual(await f.run(), { tripped: true, activeRunner: "pi17", reason, switchBackAt: midnight });
    assert.ok(f.state().dailyCalls.count >= 1);
    assert.equal(f.rows.has(elite), false);
  }
  assert.ok(fetch.mock.callCount() >= 3);
});

test("scheduled full run discovers routers, expands and scores, then stops on expansion quota", async t => {
  const f = fixture();
  f.env.INDEXER_SCORE_ONLY = "0";
  f.env.ALCHEMY_API_KEY = crypto.randomUUID();
  f.rows.set(meta, { scoredAt: new Date().toISOString() });
  let overQuota = false;
  let routers = 0;
  let transfers = 0;
  t.mock.method(globalThis, "fetch", (url, options) => {
    if (options?.method === "POST") {
      const body = JSON.parse(options.body);
      if (body.method === "eth_getCode") return Response.json({ result: "0x" + "60".repeat(5000) });
      if (body.method === "eth_blockNumber") return Response.json({ result: "0x100000" });
      if (body.method === "eth_getLogs") return Response.json({ result: [] });
      const { params } = body;
      const wallet = address.toLowerCase();
      const walletQuery = params[0].fromAddress?.toLowerCase() === wallet
        || params[0].toAddress?.toLowerCase() === wallet;
      if (walletQuery) {
        transfers++;
        return overQuota ? new Response(null, { status: 402 }) : Response.json({ result: { transfers: [] } });
      }
      if (params[0].maxCount === "0x1") {
        return Response.json({
          result: {
            transfers: [{
              hash: "0xabc",
              from: "0x3333333333333333333333333333333333333333",
              to: params[0].toAddress ?? params[0].fromAddress,
              metadata: { blockTimestamp: new Date().toISOString() },
            }],
          },
        });
      }
      if (params[0].maxCount !== "0x1") routers++;
      return Response.json({ result: { transfers: [] } });
    }
    if (new URL(url).searchParams.get("action") === "txlist") {
      routers++;
      return Response.json({ result: [] });
    }
    transfers++;
    return overQuota ? new Response(null, { status: 402 }) : success();
  });
  let job;
  await worker.scheduled({}, f.env, { waitUntil(promise) { job = promise; } });
  await job;
  assert.ok(routers > 0);
  assert.equal(transfers, 4);
  assert.ok(f.state().dailyCalls.count >= routers + transfers);
  assert.equal(f.rows.get(meta).indexerMode, "worker-daily");
  const before = f.rows.get(meta);
  overQuota = true;
  const result = await runLeaderboardIndexer(f.kv, f.env);
  assert.equal(result.activeRunner, "pi17");
  assert.equal(transfers, 6);
  assert.deepEqual(f.rows.get(meta), before);
});

test("stale scores are rescored even when discovery would otherwise run", async t => {
  const f = fixture();
  f.env.INDEXER_SCORE_ONLY = "0";
  f.rows.set(meta, {
    scoredAt: "2026-12-23T15:45:20.924Z",
    startedAt: "2026-12-22T12:00:56.801Z",
  });
  let routers = 0;
  t.mock.method(globalThis, "fetch", (url) => {
    if (new URL(url).searchParams.get("action") === "txlist") routers++;
    return success();
  });
  const result = await f.run(new Date("2026-12-23T15:40:00Z"));
  assert.equal(routers, 0);
  assert.equal(result.indexerMode, "worker-score-only");
  assert.ok(Date.parse(f.rows.get(meta).scoredAt) > Date.parse("2026-12-22T20:44:00.000Z"));
});

test("scheduled handler waits for the score run", async t => {
  const f = fixture();
  t.mock.method(globalThis, "fetch", success);
  let settled = false;
  await worker.scheduled({}, f.env, { waitUntil(promise) { promise.then(() => { settled = true; }); } });
  assert.equal(settled, true);
  assert.ok(f.rows.get(meta)?.scoredAt);
});

test("daily cap blocks readiness checks and Worker routes authenticate", async t => {
  const f = fixture();
  const fetch = t.mock.method(globalThis, "fetch", success);
  f.env.ALCHEMY_API_KEY = crypto.randomUUID();
  f.env.INDEXER_RUN_TOKEN = crypto.randomUUID();
  f.rows.set(KV_FAILOVER_STATE, recordCloudflareSuccess(defaultRunnerState(now), 1500, now));
  assert.deepEqual(await f.run(), {
    skipped: true, tripped: true, activeRunner: "pi17", reason: "daily-call-cap", switchBackAt: midnight,
  });
  const headers = { "x-indexer-token": f.env.INDEXER_RUN_TOKEN };
  const url = "https://worker.invalid/state";
  assert.equal((await worker.fetch(new Request(url), f.env)).status, 401);
  const state = await worker.fetch(new Request(url, { headers }), f.env);
  assert.equal((await state.json()).activeRunner, "pi17");
  f.rows.set(KV_FAILOVER_STATE, tripToPi17(defaultRunnerState(), "429"));
  const run = await worker.fetch(new Request("https://worker.invalid/run", { method: "POST", headers }), f.env);
  assert.equal((await run.json()).meta.skipped, true);
  assert.equal(fetch.mock.callCount(), 0);
});

// Resolve Next aliases and isolate both authentication and storage from deployed bindings.
registerHooks({
  resolve(name, context, next) {
    if (name === "@opennextjs/cloudflare") {
      return { shortCircuit: true, url: "data:text/javascript,export function getCloudflareContext(){return {env:globalThis.testEnv}}" };
    }
    if (name.startsWith("@/")) {
      return next(new URL("../" + name.slice(2) + (name.endsWith(".mjs") ? "" : ".ts"), import.meta.url).href, context);
    }
    if (name.startsWith(".") && context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href)
        && !/\.[mt]js$|\.ts$/.test(name)) return next(name + ".ts", context);
    return next(name, context);
  },
});
const ops = await import("../app/api/ops/indexer-failover/route.ts");

test("ops validates before writing, merges addresses, invalidates caches and preserves runner", async () => {
  const f = fixture();
  globalThis.testEnv = { DATA_KV: f.kv, OPS_ADMIN_SECRET: crypto.randomUUID() };
  const admin = { "x-ops-secret": globalThis.testEnv.OPS_ADMIN_SECRET };
  const call = (method, body, headers = admin) => ops[method](new Request("https://app.invalid/api/ops/indexer-failover", {
    method, headers, body: typeof body === "string" ? body : JSON.stringify(body),
  }));
  assert.equal((await call("GET", undefined, {})).status, 401);
  assert.equal((await call("POST", {}, { "x-ops-secret": "wrong" })).status, 401);
  for (const payload of ["{", { candidates: [{ ...seed, address: "bad" }] },
    { candidates: Array(501).fill(seed) }, { candidates: [{ ...seed, chains: [] }] }]) {
    const res = await call("POST", payload);
    assert.equal(res.status, 400);
    assert.ok((await res.json()).issues.length);
  }
  assert.equal(f.rows.size, 1);
  const sol = "Ab".repeat(18);
  const windows = ["30d", "90d", "180d"];
  for (const w of windows) f.rows.set("leaderboard-cache:" + w, {});
  f.rows.set(meta, { scoredAt: new Date().toISOString() });
  const ingest = await call("POST", { candidates: [
    { address: address.toLowerCase(), chains: ["base"], lastSeen: 3 },
    { address: sol, chains: ["solana"], lastSeen: 9 },
    { address: sol.toLowerCase(), chains: ["solana"] },
  ] });
  assert.equal(ingest.status, 200);
  const result = await ingest.json();
  assert.equal(result.mode, "discovery");
  assert.equal(result.candidatesAdded, 2);
  assert.equal(result.state.activeRunner, "cloudflare");
  assert.ok(Date.parse(result.state.lastPi17SuccessAt));
  assert.deepEqual(f.rows.get(candidates).map(c => c.address), [sol, address.toLowerCase(), sol.toLowerCase()]);
  assert.deepEqual(f.rows.get(candidates)[1].chains, ["ethereum", "base"]);
  assert.equal(f.rows.get(candidates)[1].lastSeen, 5);
  assert.equal(f.rows.get(meta).walletsTracked, 3);
  for (const w of windows) assert.ok(!f.rows.has("leaderboard-cache:" + w));
  const status = await (await call("GET")).json();
  assert.equal(status.shouldPi17Run, false);
  assert.equal(status.candidateCount, 3);
  assert.equal(status.scoredAt, f.rows.get(meta).scoredAt);
  assert.equal(status.evmScoredAt, f.rows.get(meta).scoredAt);
  const trip = tripToPi17(f.state(), "quota");
  f.rows.set(KV_FAILOVER_STATE, trip);
  const ranking = { byWindow: { "30d": [seed], "90d": [], "180d": [] }, wallets: [seed] };
  const full = await (await call("POST", { mode: "full", elite: ranking })).json();
  assert.equal(full.eliteUpdated, true);
  assert.equal(full.state.activeRunner, "pi17");
  assert.equal(full.state.switchBackAt, trip.switchBackAt);
  assert.equal(f.rows.get(meta).scoredAt, f.rows.get(elite).scoredAt);
  assert.equal(f.rows.get(meta).evmScoredAt, f.rows.get(meta).scoredAt);
  assert.deepEqual(f.rows.get(meta).eliteByWindow, { "30d": 1, "90d": 0, "180d": 0 });
  const evmBefore = f.rows.get(meta).evmScoredAt;
  const xrpl = await (await call("POST", { mode: "xrpl", mergeElite: true, elite: {
    scoredAt: "2026-12-23T15:45:20.924Z",
    byWindow: { "30d": [], "90d": [], "180d": [] },
    wallets: [],
  } })).json();
  assert.equal(xrpl.eliteUpdated, true);
  assert.equal(f.rows.get(meta).scoredAt, "2026-12-23T15:45:20.924Z");
  assert.equal(f.rows.get(meta).evmScoredAt, evmBefore);

  const staleEvm = new Date(Date.now() - (PI17_EVM_STALE_HOURS * 3600 * 1000) - 60_000).toISOString();
  const freshMerge = new Date().toISOString();
  f.rows.set(KV_FAILOVER_STATE, recordCloudflareSuccess(defaultRunnerState(), 4));
  f.rows.set(meta, { scoredAt: freshMerge, evmScoredAt: staleEvm, startedAt: staleEvm });
  const staleStatus = await (await call("GET")).json();
  assert.equal(staleStatus.scoredAt, freshMerge);
  assert.equal(staleStatus.evmScoredAt, staleEvm);
  assert.equal(staleStatus.shouldPi17Run, true);
  assert.equal(staleStatus.decisionReason, "cloudflare-stale");

  f.rows.set(meta, { scoredAt: freshMerge, evmScoredAt: freshMerge });
  const freshStatus = await (await call("GET")).json();
  assert.equal(freshStatus.shouldPi17Run, false);
  assert.equal(freshStatus.decisionReason, "cloudflare-healthy");

  f.rows.set(meta, { scoredAt: freshMerge });
  const fallbackStatus = await (await call("GET")).json();
  assert.equal(fallbackStatus.evmScoredAt, freshMerge);
  assert.equal(fallbackStatus.shouldPi17Run, false);
});

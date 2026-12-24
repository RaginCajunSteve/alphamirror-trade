import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(name, context, next) {
    if (name === "next/server") return next("next/server.js", context);
    if (name.startsWith("@/")) {
      return next(
        new URL("../" + name.slice(2) + (name.endsWith(".mjs") ? "" : ".ts"), import.meta.url).href,
        context,
      );
    }
    if (
      name.startsWith(".") &&
      context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href) &&
      !/\.[mt]js$|\.ts$/.test(name)
    ) {
      return next(name + ".ts", context);
    }
    return next(name, context);
  },
});

const {
  WATCHER_SIGNATURE_HEADER,
  WATCHER_TIMESTAMP_HEADER,
  buildWatcherWatchlist,
  processEvmWatcherWebhook,
  signEvmWatcherPayload,
  verifyEvmWatcherHmac,
  verifyWatchlistRequestAuth,
} = await import("../lib/evm-watcher-auth.ts");
const { POST: evmWatcherPost } = await import("../app/api/webhooks/evm-watcher/route.ts");
const { GET: watchlistGet } = await import("../app/api/internal/watcher-watchlist/route.ts");
const { buildWebhookQueueEntries } = await import("../lib/mirror-queue-dedupe.mjs");

function memoryKv(initial = {}) {
  const rows = new Map(Object.entries(structuredClone(initial)));
  return {
    rows,
    get: async (k) => (rows.has(k) ? structuredClone(rows.get(k)) : null),
    put: async (k, v) => rows.set(k, JSON.parse(v)),
  };
}

function makeRequest(url, { method = "POST", headers = {}, body } = {}) {
  return new Request(url, { method, headers, body });
}

const SECRET = "test-evm-watcher-secret-0123456789abcdef";
const ALPHA_A = "0x1111111111111111111111111111111111111111";
const ALPHA_B = "0x2222222222222222222222222222222222222222";
const TOKEN_USDC = "0x0b2c639c533813f4aa9d7837caf62653d097ff85";
const TX_1 = "0x" + "a".repeat(64);
const TX_2 = "0x" + "b".repeat(64);

test("HMAC signing & verification enforce constant-time match and replay window", () => {
  const nowSec = 1_766_590_000;
  const body = JSON.stringify({ chain: "optimism", events: [] });
  const sig = signEvmWatcherPayload(SECRET, nowSec, body);

  assert.equal(
    verifyEvmWatcherHmac({
      secret: SECRET,
      timestampHeader: String(nowSec),
      signatureHeader: sig,
      rawBody: body,
      nowSec,
    }).ok,
    true,
  );

  // sha256= prefix also accepted
  assert.equal(
    verifyEvmWatcherHmac({
      secret: SECRET,
      timestampHeader: String(nowSec),
      signatureHeader: `sha256=${sig}`,
      rawBody: body,
      nowSec,
    }).ok,
    true,
  );

  // Wrong signature rejected
  assert.equal(
    verifyEvmWatcherHmac({
      secret: SECRET,
      timestampHeader: String(nowSec),
      signatureHeader: "0".repeat(64),
      rawBody: body,
      nowSec,
    }).reason,
    "signature_mismatch",
  );

  // Stale timestamp rejected (replay guard)
  assert.equal(
    verifyEvmWatcherHmac({
      secret: SECRET,
      timestampHeader: String(nowSec - 301),
      signatureHeader: signEvmWatcherPayload(SECRET, nowSec - 301, body),
      rawBody: body,
      nowSec,
    }).reason,
    "timestamp_out_of_window",
  );

  // Future timestamp outside skew rejected
  assert.equal(
    verifyEvmWatcherHmac({
      secret: SECRET,
      timestampHeader: String(nowSec + 301),
      signatureHeader: signEvmWatcherPayload(SECRET, nowSec + 301, body),
      rawBody: body,
      nowSec,
    }).reason,
    "timestamp_out_of_window",
  );
});

test("buildWatcherWatchlist groups only active EVM mirrors by allowed chain", () => {
  const result = buildWatcherWatchlist([
    { alphaWallet: ALPHA_A.toUpperCase().replace("0X", "0x"), status: "active", allowedChains: ["optimism", "base", "solana"] },
    { alphaWallet: ALPHA_A, status: "active", allowedChains: ["optimism"] },
    { alphaWallet: ALPHA_B, status: "paused", allowedChains: ["base"] },
    { alphaWallet: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", status: "active", allowedChains: ["solana"] },
    { alphaWallet: "0x3333333333333333333333333333333333333333", status: "active" }, // defaults to base
  ]);

  assert.equal(result.activeMirrors, 3);
  assert.equal(result.totalWallets, 2);
  assert.deepEqual(result.chains.optimism, [ALPHA_A]);
  assert.deepEqual(result.chains.base, [ALPHA_A, "0x3333333333333333333333333333333333333333"]);
  assert.equal(result.chains.solana, undefined);
});

test("verifyWatchlistRequestAuth supports Bearer and HMAC, rejects invalid", () => {
  const nowSec = 1_766_590_000;
  const sig = signEvmWatcherPayload(SECRET, nowSec, "");

  assert.deepEqual(
    verifyWatchlistRequestAuth({
      secret: SECRET,
      authorizationHeader: `Bearer ${SECRET}`,
      timestampHeader: null,
      signatureHeader: null,
      nowSec,
    }),
    { ok: true, method: "bearer" },
  );

  assert.deepEqual(
    verifyWatchlistRequestAuth({
      secret: SECRET,
      authorizationHeader: null,
      timestampHeader: String(nowSec),
      signatureHeader: sig,
      nowSec,
    }),
    { ok: true, method: "hmac" },
  );

  assert.equal(
    verifyWatchlistRequestAuth({
      secret: SECRET,
      authorizationHeader: "Bearer wrong",
      timestampHeader: null,
      signatureHeader: null,
      nowSec,
    }).ok,
    false,
  );
});

test("processEvmWatcherWebhook queues active mirror signals and dedupes across Alchemy/watcher sources", async () => {
  const mirrors = [
    { alphaWallet: ALPHA_A, status: "active", allowedChains: ["optimism", "base"] },
  ];
  const existingFromAlchemy = buildWebhookQueueEntries({
    activity: [{ fromAddress: ALPHA_A, hash: TX_1, category: "token", rawContract: { address: TOKEN_USDC } }],
    chain: "optimism",
    mirrors,
    queue: [],
    executions: [],
  });
  assert.equal(existingFromAlchemy.length, 1);
  assert.equal(existingFromAlchemy[0].source, "alchemy-webhook");

  const kv = memoryKv({
    "mirrors.json": mirrors,
    "mirror-queue.json": existingFromAlchemy,
    "mirror-executions.json": [],
    "leaderboard-candidates.json": [{ address: ALPHA_A, chains: ["base"], lastSeen: 100 }],
  });

  const res = await processEvmWatcherWebhook({
    kv,
    chain: "optimism",
    payload: {
      id: "batch-1",
      chain: "optimism",
      events: [
        // TX_1 already queued by alchemy-webhook -> must be deduped!
        { txHash: TX_1, fromAddress: ALPHA_A, tokenAddress: TOKEN_USDC, tokenSymbol: "USDC", category: "token", logIndex: 1 },
        // TX_2 is fresh -> must be queued with source rust-ws-watcher
        { txHash: TX_2, fromAddress: ALPHA_A, tokenAddress: TOKEN_USDC, tokenSymbol: "USDC", category: "token", logIndex: 2 },
      ],
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.queued, 1);
  assert.equal(res.queueSkippedDuplicate, 1);
  assert.equal(res.duplicate, false);
  assert.equal(res.refreshed, 1);

  const queue = await kv.get("mirror-queue.json");
  assert.equal(queue.length, 2);
  assert.equal(queue[1].alphaTxHash, TX_2);
  assert.equal(queue[1].source, "rust-ws-watcher");
  assert.equal(queue[1].watchSource, "rust-ws-watcher");
  assert.equal(queue[1].tokenAddress, TOKEN_USDC);
  assert.equal(queue[1].tokenSymbol, "USDC");

  // Re-delivering the same batch marks duplicate=true and skips queueing
  const replay = await processEvmWatcherWebhook({
    kv,
    chain: "optimism",
    payload: {
      id: "batch-1",
      chain: "optimism",
      events: [{ txHash: TX_2, fromAddress: ALPHA_A, tokenAddress: TOKEN_USDC, category: "token", logIndex: 2 }],
    },
  });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.queued, 0);
  assert.equal(replay.queueSkippedDuplicate, 1);
});

test("Next.js routes fail closed (503) when EVM_WATCHER_SECRET is unset and reject bad auth (401)", async () => {
  const prev = process.env.EVM_WATCHER_SECRET;
  try {
    delete process.env.EVM_WATCHER_SECRET;

    const r1 = await evmWatcherPost(makeRequest("https://alphamirror.trade/api/webhooks/evm-watcher", { body: "{}" }));
    assert.equal(r1.status, 503);

    const r2 = await watchlistGet(makeRequest("https://alphamirror.trade/api/internal/watcher-watchlist", { method: "GET" }));
    assert.equal(r2.status, 503);

    process.env.EVM_WATCHER_SECRET = SECRET;

    // Missing signature -> 401
    const r3 = await evmWatcherPost(makeRequest("https://alphamirror.trade/api/webhooks/evm-watcher", { body: "{}" }));
    assert.equal(r3.status, 401);

    // Valid signature but unknown chain -> 400
    const ts = Math.floor(Date.now() / 1000);
    const badChainBody = JSON.stringify({ chain: "blast", events: [] });
    const r4 = await evmWatcherPost(
      makeRequest("https://alphamirror.trade/api/webhooks/evm-watcher", {
        body: badChainBody,
        headers: {
          [WATCHER_TIMESTAMP_HEADER]: String(ts),
          [WATCHER_SIGNATURE_HEADER]: signEvmWatcherPayload(SECRET, ts, badChainBody),
        },
      }),
    );
    assert.equal(r4.status, 400);

    // Valid signature & valid chain -> 200
    const okBody = JSON.stringify({ chain: "optimism", events: [] });
    const r5 = await evmWatcherPost(
      makeRequest("https://alphamirror.trade/api/webhooks/evm-watcher", {
        body: okBody,
        headers: {
          [WATCHER_TIMESTAMP_HEADER]: String(ts),
          [WATCHER_SIGNATURE_HEADER]: signEvmWatcherPayload(SECRET, ts, okBody),
        },
      }),
    );
    assert.equal(r5.status, 200);
    const r5Json = await r5.json();
    assert.equal(r5Json.ok, true);
    assert.equal(r5Json.chain, "optimism");

    // Watchlist route rejects unauthenticated, accepts Bearer and HMAC
    const r6 = await watchlistGet(makeRequest("https://alphamirror.trade/api/internal/watcher-watchlist", { method: "GET" }));
    assert.equal(r6.status, 401);

    const r7 = await watchlistGet(
      makeRequest("https://alphamirror.trade/api/internal/watcher-watchlist", {
        method: "GET",
        headers: { authorization: `Bearer ${SECRET}` },
      }),
    );
    assert.equal(r7.status, 200);
    const r7Json = await r7.json();
    assert.equal(r7Json.ok, true);
    assert.equal(typeof r7Json.totalWallets, "number");

    const r8 = await watchlistGet(
      makeRequest("https://alphamirror.trade/api/internal/watcher-watchlist", {
        method: "GET",
        headers: {
          [WATCHER_TIMESTAMP_HEADER]: String(ts),
          [WATCHER_SIGNATURE_HEADER]: signEvmWatcherPayload(SECRET, ts, ""),
        },
      }),
    );
    assert.equal(r8.status, 200);
  } finally {
    if (prev === undefined) delete process.env.EVM_WATCHER_SECRET;
    else process.env.EVM_WATCHER_SECRET = prev;
  }
});

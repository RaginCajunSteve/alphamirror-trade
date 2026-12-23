import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

// Resolve Next aliases and isolate storage from deployed KV bindings.
const rows = new Map();
globalThis.testEnv = {
  DATA_KV: {
    get: async (name) => (rows.has(name) ? structuredClone(rows.get(name)) : null),
    put: async (name, data) => rows.set(name, JSON.parse(data)),
  },
};
registerHooks({
  resolve(name, context, next) {
    if (name === "next/server") {
      return next("next/server.js", context);
    }
    if (name === "@opennextjs/cloudflare") {
      return { shortCircuit: true, url: "data:text/javascript,export function getCloudflareContext(){return {env:globalThis.testEnv}}" };
    }
    if (name.startsWith("@/")) {
      const bare = name.slice(2);
      const ext = /\.[mt]js$/.test(bare) ? "" : ".ts";
      return next(new URL("../" + bare + ext, import.meta.url).href, context);
    }
    if (name.startsWith(".") && context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href)
        && !/\.[mt]js$|\.ts$/.test(name)) return next(name + ".ts", context);
    return next(name, context);
  },
});

const route = await import("../app/api/webhooks/alchemy-address-activity/route.ts");
const dedupe = await import("../lib/mirror-queue-dedupe.mjs");
const paper = await import("../workers/paper-pnl.mjs");
const pipeline = await import("../workers/pipeline-cron.mjs");

const SIGNING_KEY = "test-signing-key-" + crypto.randomUUID();
process.env.ALCHEMY_WEBHOOK_SIGNING_KEY = SIGNING_KEY;

const ALPHA = "0x" + "a1".repeat(20);
const OTHER = "0x" + "b2".repeat(20);
const USER = "0x" + "c3".repeat(20);
const TOKEN = "0x" + "d4".repeat(20);
const H1 = "0x" + "11".repeat(32);
const H2 = "0x" + "22".repeat(32);
const H3 = "0x" + "33".repeat(32);

function sign(body, key = SIGNING_KEY) {
  return createHmac("sha256", key).update(body, "utf8").digest("hex");
}

async function post(payload, { signature } = {}) {
  const body = JSON.stringify(payload);
  const headers = { "content-type": "application/json" };
  const sig = signature === undefined ? sign(body) : signature;
  if (sig !== null) headers["x-alchemy-signature"] = sig;
  return route.POST(new Request("https://alphamirror.trade/api/webhooks/alchemy-address-activity", {
    method: "POST", headers, body,
  }));
}

function activityPayload(id, activity, network = "BASE_MAINNET") {
  return { id, webhookId: "wh_test", type: "ADDRESS_ACTIVITY", event: { network, activity } };
}

function seedMirrors() {
  rows.clear();
  rows.set("mirrors.json", [
    { id: "m-paper", userAddress: USER, alphaWallet: ALPHA, status: "active", mode: "paper",
      perTradeCapUsd: 100, dailyCapUsd: 500, userRatioPct: 50, allowedChains: ["base", "optimism"] },
    { id: "m-paused", userAddress: USER, alphaWallet: OTHER, status: "paused", mode: "paper",
      perTradeCapUsd: 100, dailyCapUsd: 500, userRatioPct: 50, allowedChains: ["base"] },
  ]);
  rows.set("mirror-queue.json", []);
  rows.set("mirror-executions.json", []);
  rows.set("leaderboard-candidates.json", [{ address: ALPHA, chains: [], lastSeen: 0 }]);
}

const kv = () => globalThis.testEnv.DATA_KV;

test("unsigned or badly signed webhook requests return 401 and do not touch the queue", async () => {
  seedMirrors();
  const payload = activityPayload("evt-unauth", [{ fromAddress: ALPHA, toAddress: OTHER, hash: H1, category: "external" }]);
  assert.equal((await post(payload, { signature: null })).status, 401);
  assert.equal((await post(payload, { signature: sign(JSON.stringify(payload), "wrong-key") })).status, 401);
  assert.deepEqual(rows.get("mirror-queue.json"), []);
});

test("signed webhook enqueues an active mirror's alpha trade with the keeper schema", async () => {
  seedMirrors();
  const res = await post(activityPayload("evt-1", [
    { fromAddress: ALPHA.toUpperCase().replace("0X", "0x"), toAddress: OTHER, hash: H1, category: "token",
      asset: "TKN", rawContract: { address: TOKEN } },
    // second log of the same tx must not create a second entry
    { fromAddress: ALPHA, toAddress: OTHER, hash: H1, category: "erc20", logIndex: 1 },
  ]));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.queued, 1);
  assert.equal(body.chain, "base");
  const queue = rows.get("mirror-queue.json");
  assert.equal(queue.length, 1);
  const entry = queue[0];
  assert.equal(entry.alphaWallet.toLowerCase(), ALPHA);
  assert.equal(entry.chain, "base");
  assert.equal(entry.status, "queued");
  assert.equal(entry.newTransfers, 1);
  assert.equal(entry.alphaTxHash, H1);
  assert.deepEqual(entry.txHashes, [H1]);
  assert.equal(entry.source, "alchemy-webhook");
  assert.equal(entry.tokenAddress, TOKEN);
  assert.ok(!Number.isNaN(Date.parse(entry.timestamp)));
  assert.match(entry.id, /^mq-/);
  // candidate lastSeen refresh still works
  assert.equal(body.refreshed, 1);
  assert.ok(rows.get("leaderboard-candidates.json")[0].lastSeen > 0);
});

test("repeat delivery of the same tx hash is deduplicated (same event and new event id)", async () => {
  seedMirrors();
  const first = activityPayload("evt-dup", [{ fromAddress: ALPHA, toAddress: OTHER, hash: H1, category: "external" }]);
  assert.equal((await (await post(first)).json()).queued, 1);
  const again = await (await post(first)).json();
  assert.equal(again.duplicate, true);
  assert.equal(again.queued, 0);
  const resent = await (await post(activityPayload("evt-dup-resent", [
    { fromAddress: ALPHA, toAddress: OTHER, hash: H1.toUpperCase().replace("0X", "0x"), category: "external" },
  ]))).json();
  assert.equal(resent.queued, 0);
  assert.equal(resent.queueSkippedDuplicate, 1);
  assert.equal(rows.get("mirror-queue.json").length, 1);
});

test("tx already recorded by the keeper poll (queue txHashes or executions) is not re-queued", async () => {
  seedMirrors();
  rows.set("mirror-queue.json", [{ id: "mq-poll", alphaWallet: ALPHA, chain: "base", newTransfers: 1,
    timestamp: new Date().toISOString(), status: "simulated", txHashes: [H2], alphaTxHash: H2 }]);
  rows.set("mirror-executions.json", [{ id: "ex-1", mirrorId: "m-paper", alphaWallet: ALPHA, chain: "base",
    mode: "paper", queueId: "mq-old", tradeUsd: 50, pnlUsd: 0, platformFeeUsd: 0, status: "simulated", alphaTxHash: H3 }]);
  const body = await (await post(activityPayload("evt-poll", [
    { fromAddress: ALPHA, toAddress: OTHER, hash: H2, category: "external" },
    { fromAddress: ALPHA, toAddress: OTHER, hash: H3, category: "external" },
  ]))).json();
  assert.equal(body.queued, 0);
  assert.equal(rows.get("mirror-queue.json").length, 1);
});

test("unmirrored, paused, incoming-only, and wrong-chain activity is ignored", async () => {
  seedMirrors();
  const stranger = "0x" + "e5".repeat(20);
  let body = await (await post(activityPayload("evt-ignore-1", [
    { fromAddress: stranger, toAddress: ALPHA, hash: H1, category: "external" }, // incoming to alpha
    { fromAddress: OTHER, toAddress: stranger, hash: H2, category: "external" }, // paused mirror
  ]))).json();
  assert.equal(body.queued, 0);
  body = await (await post(activityPayload("evt-ignore-2", [
    { fromAddress: ALPHA, toAddress: stranger, hash: H3, category: "external" },
  ], "ARB_MAINNET"))).json(); // arbitrum not in allowedChains
  assert.equal(body.queued, 0);
  assert.equal(rows.get("mirror-queue.json").length, 0);
});

test("dedupe helpers: watcher entries drop hashes already queued by webhook", () => {
  const known = dedupe.knownTradeKeys(
    [{ chain: "base", alphaWallet: ALPHA, alphaTxHash: H1, source: "alchemy-webhook" }],
    [],
  );
  assert.equal(dedupe.pruneWatcherEntry({ chain: "base", alphaWallet: ALPHA.toUpperCase().replace("0X", "0x"), txHashes: [H1], alphaTxHash: H1 }, known), null);
  const partial = dedupe.pruneWatcherEntry({ chain: "base", alphaWallet: ALPHA, txHashes: [H1, H2], alphaTxHash: H1 }, known);
  assert.deepEqual(partial.txHashes, [H2]);
  assert.equal(partial.alphaTxHash, H2);
  const noHash = { chain: "base", alphaWallet: ALPHA };
  assert.equal(dedupe.pruneWatcherEntry(noHash, known), noHash);
});

test("pipeline-cron has no Math.random and paper PnL math is deterministic", () => {
  const src = readFileSync(new URL("../workers/pipeline-cron.mjs", import.meta.url), "utf8");
  assert.equal(src.includes("Math.random"), false);
  assert.equal(paper.markToMarketPnlUsd({ tradeUsd: 100, entryPriceUsd: 2000, markPriceUsd: 2000, estimatedCostUsd: 0 }), 0);
  assert.equal(paper.markToMarketPnlUsd({ tradeUsd: 100, entryPriceUsd: 2000, markPriceUsd: 2200, estimatedCostUsd: 0 }), 10);
  assert.equal(paper.markToMarketPnlUsd({ tradeUsd: 100, entryPriceUsd: 2000, markPriceUsd: 1800, estimatedCostUsd: 0 }), -10);
  assert.equal(paper.markToMarketPnlUsd({ tradeUsd: 100, entryPriceUsd: 2000, markPriceUsd: 2200, estimatedCostUsd: 0.3 }), 9.7);
  assert.equal(paper.markToMarketPnlUsd({ tradeUsd: 100, entryPriceUsd: null, markPriceUsd: 2200 }), 0);
  const fill = paper.paperEntryFields({ tradeUsd: 50, asset: { kind: "native", chain: "base", symbol: "ETH" }, priceUsd: 3000 });
  assert.equal(fill.entryPriceUsd, 3000);
  assert.equal(fill.markPriceUsd, 3000);
  assert.equal(fill.pnlUsd, -0.15);
  assert.equal(fill.priceSource, "alchemy-prices");
});

function mockPrices({ native = {}, tokens = {}, fail = false } = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push(String(url).replace(/prices\/v1\/[^/]+/, "prices/v1/<key>"));
    if (fail) throw new Error("network down");
    if (String(url).includes("/tokens/by-symbol")) {
      const symbols = new URL(String(url)).searchParams.getAll("symbols");
      return Response.json({ data: symbols.map((s) => ({ symbol: s, prices: native[s] != null ? [{ currency: "usd", value: String(native[s]) }] : [] })) });
    }
    const body = JSON.parse(init.body);
    return Response.json({ data: body.addresses.map((a) => ({ ...a, prices: tokens[a.address] != null ? [{ currency: "usd", value: String(tokens[a.address]) }] : [] })) });
  };
  return { impl, calls };
}

test("keeper paper fills record real entry prices and 0 PnL minus estimated cost", async (t) => {
  seedMirrors();
  rows.set("mirror-queue.json", [{ id: "mq-w1", alphaWallet: ALPHA, chain: "base", newTransfers: 1, status: "queued",
    timestamp: new Date().toISOString(), alphaTxHash: H1, txHashes: [H1], source: "alchemy-webhook" }]);
  const prices = mockPrices({ native: { ETH: 2500 } });
  t.mock.method(globalThis, "fetch", prices.impl);
  const processed = await pipeline.keeperTick(kv(), { ALCHEMY_API_KEY: "test" });
  assert.equal(processed, 1);
  const [exec] = rows.get("mirror-executions.json");
  assert.equal(exec.mode, "paper");
  assert.equal(exec.tradeUsd, 50);
  assert.equal(exec.entryPriceUsd, 2500);
  assert.equal(exec.markPriceUsd, 2500);
  assert.equal(exec.pnlUsd, -0.15);
  assert.equal(exec.priceSource, "alchemy-prices");
  assert.equal(exec.alphaTxHash, H1);
  assert.equal(rows.get("mirror-queue.json")[0].status, "simulated");
  assert.ok(prices.calls.some((u) => u.includes("/tokens/by-symbol")));

  // Mark to market on a later tick: ETH 2500 -> 2750 = +10% of $50 = $5, minus $0.15 cost.
  const later = mockPrices({ native: { ETH: 2750 } });
  globalThis.fetch = later.impl;
  assert.equal(await pipeline.markOpenPaperTrades(kv(), { ALCHEMY_API_KEY: "test" }), 1);
  const marked = rows.get("mirror-executions.json")[0];
  assert.equal(marked.markPriceUsd, 2750);
  assert.equal(marked.pnlUsd, 4.85);
});

test("paper fill uses the detected token price when the webhook recorded a token", async (t) => {
  seedMirrors();
  rows.set("mirror-queue.json", [{ id: "mq-w2", alphaWallet: ALPHA, chain: "optimism", newTransfers: 1, status: "queued",
    timestamp: new Date().toISOString(), alphaTxHash: H2, txHashes: [H2], tokenAddress: TOKEN, source: "alchemy-webhook" }]);
  const prices = mockPrices({ tokens: { [TOKEN]: 4 } });
  t.mock.method(globalThis, "fetch", prices.impl);
  await pipeline.keeperTick(kv(), { ALCHEMY_API_KEY: "test" });
  const [exec] = rows.get("mirror-executions.json");
  assert.equal(exec.entryPriceUsd, 4);
  assert.equal(exec.paperAsset, TOKEN);
  assert.equal(exec.pnlUsd, -0.15);
  const later = mockPrices({ tokens: { [TOKEN]: 3 } });
  globalThis.fetch = later.impl;
  await pipeline.markOpenPaperTrades(kv(), { ALCHEMY_API_KEY: "test" });
  assert.equal(rows.get("mirror-executions.json")[0].pnlUsd, -12.65);
});

test("price API failure records pnlUsd 0 with priceSource unavailable", async (t) => {
  seedMirrors();
  rows.set("mirror-queue.json", [{ id: "mq-w3", alphaWallet: ALPHA, chain: "base", newTransfers: 1, status: "queued",
    timestamp: new Date().toISOString(), alphaTxHash: H3, txHashes: [H3] }]);
  t.mock.method(globalThis, "fetch", mockPrices({ fail: true }).impl);
  await pipeline.keeperTick(kv(), { ALCHEMY_API_KEY: "test" });
  const [exec] = rows.get("mirror-executions.json");
  assert.equal(exec.pnlUsd, 0);
  assert.equal(exec.entryPriceUsd, null);
  assert.equal(exec.markPriceUsd, null);
  assert.equal(exec.priceSource, "unavailable");
  await pipeline.markOpenPaperTrades(kv(), { ALCHEMY_API_KEY: "test" });
  assert.equal(rows.get("mirror-executions.json")[0].pnlUsd, 0);

  // Missing API key is also "unavailable", never random.
  seedMirrors();
  rows.set("mirror-queue.json", [{ id: "mq-w4", alphaWallet: ALPHA, chain: "base", newTransfers: 1, status: "queued",
    timestamp: new Date().toISOString(), alphaTxHash: H3, txHashes: [H3] }]);
  await pipeline.keeperTick(kv(), {});
  assert.equal(rows.get("mirror-executions.json")[0].priceSource, "unavailable");
  assert.equal(rows.get("mirror-executions.json")[0].pnlUsd, 0);
});

test("keeper does not execute the same alpha tx twice for one mirror", async (t) => {
  seedMirrors();
  t.mock.method(globalThis, "fetch", mockPrices({ native: { ETH: 2500 } }).impl);
  rows.set("mirror-queue.json", [
    { id: "mq-a", alphaWallet: ALPHA, chain: "base", newTransfers: 1, status: "queued", timestamp: new Date().toISOString(), alphaTxHash: H1, txHashes: [H1], source: "alchemy-webhook" },
    { id: "mq-b", alphaWallet: ALPHA, chain: "base", newTransfers: 1, status: "queued", timestamp: new Date().toISOString(), alphaTxHash: H1, txHashes: [H1] },
  ]);
  await pipeline.keeperTick(kv(), { ALCHEMY_API_KEY: "test" });
  assert.equal(rows.get("mirror-executions.json").length, 1);
  assert.deepEqual(rows.get("mirror-queue.json").map((q) => q.status), ["simulated", "simulated"]);
});

test("webhook entry is processed end to end by the keeper into a priced paper execution", async (t) => {
  seedMirrors();
  t.mock.method(globalThis, "fetch", mockPrices({ native: { ETH: 2000 } }).impl);
  const body = await (await post(activityPayload("evt-e2e", [
    { fromAddress: ALPHA, toAddress: OTHER, hash: H1, category: "external" },
  ], "OPT_MAINNET"))).json();
  assert.equal(body.queued, 1);
  await pipeline.keeperTick(kv(), { ALCHEMY_API_KEY: "test" });
  const execs = rows.get("mirror-executions.json");
  assert.equal(execs.length, 1);
  assert.equal(execs[0].chain, "optimism");
  assert.equal(execs[0].entryPriceUsd, 2000);
  assert.equal(execs[0].alphaTxHash, H1);
});

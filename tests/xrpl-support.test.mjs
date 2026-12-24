import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const rows = new Map();
globalThis.testEnv = {
  OPS_ADMIN_SECRET: "test-ops-secret-xrpl",
  DATA_KV: {
    get: async (name) => structuredClone(rows.get(name) ?? null),
    put: async (name, data) => rows.set(name, JSON.parse(data)),
    delete: async (name) => rows.delete(name),
  },
};

registerHooks({
  resolve(name, context, next) {
    if (name === "@opennextjs/cloudflare") {
      return { shortCircuit: true, url: "data:text/javascript,export function getCloudflareContext(){return {env:globalThis.testEnv}}" };
    }
    if (name.startsWith("@/")) {
      const target = name.slice(2);
      const suffix = target.endsWith(".mjs") || target.endsWith(".ts") ? "" : ".ts";
      return next(new URL("../" + target + suffix, import.meta.url).href, context);
    }
    if (
      name.startsWith(".") &&
      context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href) &&
      !name.endsWith(".ts") &&
      !name.endsWith(".mjs")
    ) {
      return next(name + ".ts", context);
    }
    return next(name, context);
  },
});

const validation = await import("../lib/validation.ts");
const failoverRoute = await import("../app/api/ops/indexer-failover/route.ts");
const mirrorQueueRoute = await import("../app/api/mirror-queue/route.ts");
const mirrorsRoute = await import("../app/api/mirrors/route.ts");
const auth = await import("../lib/wallet-auth.ts");

const VALID_XRPL = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";
const VALID_XRPL_2 = "rDsbeomae4FXwgQTJp9Rs64Qg9vDiTCdBv";
const VALID_EVM = "0x" + "ab".repeat(20);
const ADMIN_HEADERS = {
  "content-type": "application/json",
  "x-ops-secret": "test-ops-secret-xrpl",
};

test("XRPL address validation accepts classic r... addresses and rejects invalid ones", () => {
  assert.equal(validation.isXrplAddress(VALID_XRPL), true);
  assert.equal(validation.isXrplAddress(VALID_XRPL_2), true);
  assert.equal(validation.isXrplAddress("rShort"), false);
  assert.equal(validation.isXrplAddress("xPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe"), false);
  assert.equal(validation.isXrplAddress("r0OIlSjq2YGrBMTttX4GZHjKu9dyfzbpAYe"), false);
  assert.equal(validation.isXrplAddress("rZZZZZZZZZZZZZZZZZZZZZZZZZ"), false);
  assert.equal(validation.isXrplAddress(VALID_EVM), false);

  const okMirror = validation.mirrorMutation.safeParse({
    alphaWallet: VALID_XRPL,
    mode: "paper",
    allowedChains: ["xrpl"],
  });
  assert.equal(okMirror.success, true);
});

test("POST /api/ops/indexer-failover merges XRPL candidates and elite wallets without wiping EVM", async () => {
  rows.clear();
  const evmWallet = {
    address: VALID_EVM,
    chainsActive: ["base"],
    scores: {
      "30d": { wallet: VALID_EVM, window: "30d", roi: 1.5, maxDrawdown: 0.1, riskAdjRoi: 15, winRate: 0.8, avgWinnerGain: 0.2, percentile: 99, tradeCount: 10, volumeUsd: 5000 },
      "90d": { wallet: VALID_EVM, window: "90d", roi: 1.5, maxDrawdown: 0.1, riskAdjRoi: 15, winRate: 0.8, avgWinnerGain: 0.2, percentile: 99, tradeCount: 10, volumeUsd: 5000 },
      "180d": { wallet: VALID_EVM, window: "180d", roi: 1.5, maxDrawdown: 0.1, riskAdjRoi: 15, winRate: 0.8, avgWinnerGain: 0.2, percentile: 99, tradeCount: 10, volumeUsd: 5000 },
    },
    strategy: {
      wallet: VALID_EVM,
      archetype: "EVM trader",
      holdAvgDays: 2,
      mcapPreference: "Mid-cap",
      chainWeights: { ethereum: 0, base: 1, arbitrum: 0, polygon: 0, unichain: 0, linea: 0, optimism: 0, bsc: 0, avalanche: 0, scroll: 0, xrpl: 0 },
      entryPatterns: [],
      confidenceScore: 0.9,
      riskScore: 4,
    },
    equityCurve: { "30d": [], "90d": [], "180d": [] },
  };
  rows.set("leaderboard-elite.json", {
    scoredAt: "2026-12-22T00:00:00.000Z",
    byWindow: { "30d": [evmWallet], "90d": [evmWallet], "180d": [evmWallet] },
    wallets: [evmWallet],
  });
  rows.set("indexer-runner-state.json", {
    activeRunner: "cloudflare",
    reason: "healthy",
    trippedAt: null,
    switchBackAt: null,
    lastCloudflareSuccessAt: "2026-12-22T12:00:00.000Z",
    lastPi17SuccessAt: null,
    dailyCalls: { date: "2026-12-22", count: 10 },
    updatedAt: "2026-12-22T12:00:00.000Z",
  });

  const xrplWallet = {
    ...evmWallet,
    address: VALID_XRPL,
    chainsActive: ["xrpl"],
    strategy: { ...evmWallet.strategy, wallet: VALID_XRPL, archetype: "XRPL DEX / AMM trader" },
  };

  const res = await failoverRoute.POST(new Request("https://alphamirror.trade/api/ops/indexer-failover", {
    method: "POST",
    headers: ADMIN_HEADERS,
    body: JSON.stringify({
      mode: "xrpl",
      mergeElite: true,
      candidates: [{ address: VALID_XRPL, chains: ["xrpl"], lastSeen: 1797950000, source: "pi17-xrpl" }],
      elite: {
        byWindow: { "30d": [xrplWallet], "90d": [xrplWallet], "180d": [xrplWallet] },
        wallets: [xrplWallet],
      },
    }),
  }));

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.candidatesAdded, 1);
  assert.equal(body.eliteUpdated, true);
  assert.equal(body.state.activeRunner, "cloudflare");
  assert.equal(body.state.lastPi17SuccessAt, null);

  const storedElite = rows.get("leaderboard-elite.json");
  assert.equal(storedElite.wallets.length, 2);
  assert.ok(storedElite.wallets.some((w) => w.address === VALID_EVM));
  assert.ok(storedElite.wallets.some((w) => w.address === VALID_XRPL));
});

test("POST /api/mirror-queue requires ops auth and deduplicates XRPL swap signals by txHash", async () => {
  rows.clear();
  const unauth = await mirrorQueueRoute.POST(new Request("https://alphamirror.trade/api/mirror-queue", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ alphaWallet: VALID_XRPL, chain: "xrpl", newTransfers: 1 }),
  }));
  assert.equal(unauth.status, 401);

  const signal = {
    alphaWallet: VALID_XRPL,
    chain: "xrpl",
    newTransfers: 1,
    txHash: "A1B2C3D4E5F60718293A4B5C6D7E8F90A1B2C3D4E5F60718293A4B5C6D7E8F90",
    txType: "OfferCreate",
    ledgerSeq: 109166726,
    detail: "DEX OfferCreate 500 XRP",
    executionMode: "client_sign",
  };

  const first = await mirrorQueueRoute.POST(new Request("https://alphamirror.trade/api/mirror-queue", {
    method: "POST",
    headers: ADMIN_HEADERS,
    body: JSON.stringify({ signals: [signal] }),
  }));
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.added, 1);
  assert.equal(firstBody.skipped, 0);

  const dup = await mirrorQueueRoute.POST(new Request("https://alphamirror.trade/api/mirror-queue", {
    method: "POST",
    headers: ADMIN_HEADERS,
    body: JSON.stringify({ signals: [signal] }),
  }));
  assert.equal(dup.status, 200);
  const dupBody = await dup.json();
  assert.equal(dupBody.added, 0);
  assert.equal(dupBody.skipped, 1);

  const list = await mirrorQueueRoute.GET(new Request("https://alphamirror.trade/api/mirror-queue", {
    headers: ADMIN_HEADERS,
  }));
  assert.equal(list.status, 200);
  const listBody = await list.json();
  assert.equal(listBody.queue.length, 1);
  assert.equal(listBody.queue[0].chain, "xrpl");
  assert.equal(listBody.queue[0].txType, "OfferCreate");
});

test("POST /api/mirrors accepts XRPL r... target wallet for authenticated user", async () => {
  rows.clear();
  process.env.SESSION_SECRET = "xrpl-test-session-secret";
  const account = privateKeyToAccount(generatePrivateKey());
  const sessionToken = await auth.createSessionToken(account.address, "evm", process.env.SESSION_SECRET);

  const createRes = await mirrorsRoute.POST(new Request("https://alphamirror.trade/api/mirrors", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: `am_session=${sessionToken}`,
    },
    body: JSON.stringify({
      alphaWallet: VALID_XRPL,
      mode: "paper",
      perTradeCapUsd: 250,
      dailyCapUsd: 1000,
      userRatioPct: 10,
      allowedChains: ["xrpl"],
    }),
  }));
  assert.equal(createRes.status, 200);
  const created = await createRes.json();
  assert.equal(created.mirror.alphaWallet, VALID_XRPL);
  assert.deepEqual(created.mirror.allowedChains, ["xrpl"]);
});

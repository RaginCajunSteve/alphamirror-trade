import assert from "node:assert/strict";
import test from "node:test";
import { getAddress } from "viem";
import { readFileSync } from "node:fs";
import { watcherTick, keeperTick } from "../workers/pipeline-cron.mjs";
import { WATCH_CHAIN_KEYS, watchRpcUrls } from "../workers/chain-config.mjs";
import {
  EVM_WATCH_CHAIN_KEYS,
  alphaAddressFamily,
  cursorDelta,
  fetchStellarActivity,
  fetchTronActivity,
  fetchXrplActivity,
  nonEvmExecutionMode,
  watchTargetsForMirror,
} from "../workers/watcher-multichain.mjs";

const TEN_EVM = ["ethereum", "base", "arbitrum", "optimism", "polygon", "unichain", "linea", "bsc", "avalanche", "scroll"];
const EVM_WALLET = "0x" + "a".repeat(40);
const XRPL_WALLET = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const STELLAR_WALLET = "G" + "A".repeat(55);
const TRON_WALLET = "T" + "A".repeat(33);
const SOLANA_WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

function memoryKv(initial = {}) {
  const rows = new Map(Object.entries(structuredClone(initial)));
  return {
    rows,
    get: async (k) => (rows.has(k) ? structuredClone(rows.get(k)) : null),
    put: async (k, v) => rows.set(k, JSON.parse(v)),
  };
}

function mirror(alphaWallet, allowedChains, mode = "paper", extra = {}) {
  return {
    id: "mirror-" + Math.random().toString(36).slice(2, 8),
    userAddress: "0x" + "b".repeat(40),
    alphaWallet,
    status: "active",
    mode,
    perTradeCapUsd: 100,
    dailyCapUsd: 1000,
    userRatioPct: 50,
    allowedChains,
    ...extra,
  };
}

// ---------------------------------------------------------------- routing

test("watch config covers all 10 EVM chains in both the worker and the site config", async () => {
  assert.deepEqual([...WATCH_CHAIN_KEYS].sort(), [...TEN_EVM].sort());
  assert.deepEqual([...EVM_WATCH_CHAIN_KEYS].sort(), [...TEN_EVM].sort());
  const src = readFileSync(new URL("../lib/network-config.ts", import.meta.url), "utf8");
  const block = (name) => src.slice(src.indexOf("export const " + name), src.indexOf("];", src.indexOf("export const " + name)));
  const keys = (name) => [...block(name).matchAll(/"([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(keys("KEEPER_WATCH_CHAINS").sort(), [...TEN_EVM].sort());
  assert.deepEqual(keys("KEEPER_WATCH_NON_EVM_CHAINS"), ["xrpl", "stellar", "tron"]);
  assert.ok(src.includes("export function watcherChainsLabel()"));
  const dash = readFileSync(new URL("../app/dashboard/page.tsx", import.meta.url), "utf8");
  assert.ok(dash.includes("{watcherChainsLabel()}"));
  assert.ok(!dash.includes("keeperWatchChainsLabel()} and XRPL"));
});

test("each EVM watch chain prefers keyed Alchemy, then env override, then its own public RPC", () => {
  for (const chain of TEN_EVM) {
    const keyed = watchRpcUrls(chain, { ALCHEMY_API_KEY: "k" });
    assert.match(keyed[0], /\.g\.alchemy\.com\/v2\/k$/, chain);
    const pub = watchRpcUrls(chain, { ["RPC_URL_" + chain.toUpperCase()]: "https://override.example/" + chain });
    assert.equal(pub[0], "https://override.example/" + chain);
    assert.ok(pub.length >= 2, chain + " has a public fallback");
    if (chain !== "base") assert.ok(!pub.includes("https://mainnet.base.org"), chain + " must not fall back to Base RPC");
  }
});

test("address family detection", () => {
  assert.equal(alphaAddressFamily(EVM_WALLET), "evm");
  assert.equal(alphaAddressFamily(XRPL_WALLET), "xrpl");
  assert.equal(alphaAddressFamily(STELLAR_WALLET), "stellar");
  assert.equal(alphaAddressFamily(TRON_WALLET), "tron");
  assert.equal(alphaAddressFamily(SOLANA_WALLET), null);
  assert.equal(alphaAddressFamily("not-an-address"), null);
});

test("EVM mirrors route to every allowed EVM chain among the 10", () => {
  const all = watchTargetsForMirror(mirror(EVM_WALLET, TEN_EVM), getAddress);
  assert.deepEqual(all.map((t) => t.chain).sort(), [...TEN_EVM].sort());
  assert.ok(all.every((t) => t.family === "evm" && t.wallet === getAddress(EVM_WALLET)));
  const some = watchTargetsForMirror(mirror(EVM_WALLET, ["polygon", "scroll", "xrpl", "solana"]), getAddress);
  assert.deepEqual(some.map((t) => t.chain), ["polygon", "scroll"]);
  // Legacy default: missing allowedChains means Base only.
  assert.deepEqual(watchTargetsForMirror(mirror(EVM_WALLET, undefined), getAddress).map((t) => t.chain), ["base"]);
});

test("XRPL, Stellar and TRON mirrors route to their own chain; Solana and paused mirrors are skipped", () => {
  assert.deepEqual(watchTargetsForMirror(mirror(XRPL_WALLET, ["xrpl"])), [{ chain: "xrpl", wallet: XRPL_WALLET, family: "xrpl" }]);
  assert.deepEqual(watchTargetsForMirror(mirror(STELLAR_WALLET, ["stellar"])).map((t) => t.chain), ["stellar"]);
  assert.deepEqual(watchTargetsForMirror(mirror(TRON_WALLET, undefined)).map((t) => t.chain), ["tron"]);
  assert.deepEqual(watchTargetsForMirror(mirror(TRON_WALLET, ["base"])), []);
  assert.deepEqual(watchTargetsForMirror(mirror(SOLANA_WALLET, ["solana"])), []);
  assert.deepEqual(watchTargetsForMirror(mirror(XRPL_WALLET, ["xrpl"], "paper", { status: "paused" })), []);
});

test("non-EVM execution mode is paper, or client_sign for a live XRPL mirror", () => {
  assert.equal(nonEvmExecutionMode([mirror(XRPL_WALLET, ["xrpl"])], "xrpl", XRPL_WALLET), "paper");
  assert.equal(nonEvmExecutionMode([mirror(XRPL_WALLET, ["xrpl"], "live")], "xrpl", XRPL_WALLET), "client_sign");
  assert.equal(nonEvmExecutionMode([mirror(STELLAR_WALLET, ["stellar"])], "stellar", STELLAR_WALLET), "paper");
  assert.equal(nonEvmExecutionMode([mirror(TRON_WALLET, ["tron"])], "tron", TRON_WALLET), "paper");
});

// ---------------------------------------------------------------- delta detection

test("cursor delta: baseline first, unchanged cursor, and new hashes counted", () => {
  const a1 = { cursor: "H2", hashes: ["H2", "H1"] };
  assert.equal(cursorDelta(undefined, a1).changed, false);
  assert.equal(cursorDelta("H2", a1).changed, false);
  const a2 = { cursor: "H4", hashes: ["H4", "H3", "H2", "H1"] };
  assert.deepEqual(cursorDelta("H2", a2), { changed: true, newCount: 2, newHashes: ["H4", "H3"] });
  // Previous cursor fell off the page: still one signal.
  assert.deepEqual(cursorDelta("H0", a2), { changed: true, newCount: 4, newHashes: ["H4", "H3", "H2", "H1"] });
  // First activity on a previously empty account.
  assert.equal(cursorDelta("none", { cursor: "H1", hashes: ["H1"] }).newCount, 1);
  assert.equal(cursorDelta("H1", null).changed, false);
});

// ---------------------------------------------------------------- fetchers

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("XRPL fetcher reads account_tx, falls back across public RPCs, handles unfunded accounts", async () => {
  const calls = [];
  const ok = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (url.includes("xrplcluster")) return jsonResponse({}, 503);
    return jsonResponse({ result: { status: "success", transactions: [
      { tx: { hash: "abc1", TransactionType: "OfferCreate", ledger_index: 900 } },
      { tx: { hash: "abc0", TransactionType: "Payment", ledger_index: 899 } },
    ] } });
  };
  const a = await fetchXrplActivity(XRPL_WALLET, {}, ok);
  assert.equal(a.cursor, "ABC1");
  assert.deepEqual(a.hashes, ["ABC1", "ABC0"]);
  assert.equal(a.ledgerSeq, 900);
  assert.equal(calls[0].body.method, "account_tx");
  assert.equal(calls[0].body.params[0].account, XRPL_WALLET);

  const unfunded = await fetchXrplActivity(XRPL_WALLET, { XRPL_RPC_URL: "https://xrpl.example" }, async () =>
    jsonResponse({ result: { status: "error", error: "actNotFound" } }));
  assert.equal(unfunded.cursor, "none");
  assert.equal(await fetchXrplActivity(XRPL_WALLET, {}, async () => { throw new Error("down"); }), null);
});

test("Stellar fetcher reads Horizon operations newest-first and treats 404 as empty", async () => {
  const urls = [];
  const a = await fetchStellarActivity(STELLAR_WALLET, { STELLAR_HORIZON_URL: "https://horizon.example/" }, async (url) => {
    urls.push(url);
    return jsonResponse({ _embedded: { records: [
      { paging_token: "30", transaction_hash: "TX3", type: "path_payment_strict_send" },
      { paging_token: "20", transaction_hash: "TX2", type: "payment" },
    ] } });
  });
  assert.equal(urls[0], "https://horizon.example/accounts/" + STELLAR_WALLET + "/operations?order=desc&limit=5");
  assert.equal(a.cursor, "tx3");
  assert.deepEqual(a.hashes, ["tx3", "tx2"]);
  assert.equal((await fetchStellarActivity(STELLAR_WALLET, {}, async () => jsonResponse({}, 404))).cursor, "none");
});

test("TRON fetcher reads TronGrid account transactions and sends the key when configured", async () => {
  let seen;
  const a = await fetchTronActivity(TRON_WALLET, { TRONGRID_API_KEY: "tk" }, async (url, init) => {
    seen = { url, headers: init.headers };
    return jsonResponse({ success: true, data: [
      { txID: "TR2", raw_data: { contract: [{ type: "TriggerSmartContract" }] } },
      { txID: "TR1", raw_data: { contract: [{ type: "TransferContract" }] } },
    ] });
  });
  assert.match(seen.url, /api\.trongrid\.io\/v1\/accounts\/T/);
  assert.equal(seen.headers["TRON-PRO-API-KEY"], "tk");
  assert.equal(a.cursor, "tr2");
  assert.deepEqual(a.types, ["TriggerSmartContract", "TransferContract"]);
  assert.equal(await fetchTronActivity(TRON_WALLET, {}, async () => jsonResponse({}, 429)), null);
});

// ---------------------------------------------------------------- watcherTick end to end

/** Mock fetch for EVM JSON-RPC (nonce per chain), XRPL, Horizon, TronGrid. */
function installFetch(world) {
  const original = globalThis.fetch;
  const log = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const bodyText = init.body ?? (typeof input !== "string" ? await input.clone().text().catch(() => "") : "");
    log.push(url);
    if (url.includes("horizon")) {
      const recs = world.stellar ?? [];
      return jsonResponse({ _embedded: { records: recs.map((h, i) => ({ paging_token: String(100 - i), transaction_hash: h, type: "payment" })) } });
    }
    if (url.includes("trongrid")) {
      return jsonResponse({ success: true, data: (world.tron ?? []).map((h) => ({ txID: h })) });
    }
    const body = bodyText ? JSON.parse(bodyText) : {};
    if (body.method === "account_tx") {
      return jsonResponse({ result: { status: "success", transactions: (world.xrpl ?? []).map((h) => ({ tx: { hash: h, TransactionType: "Payment", ledger_index: 1 } })) } });
    }
    const chain = TEN_EVM.find((c) => url.includes("/" + c) || url.includes(CHAIN_HOST_HINT[c]));
    if (body.method === "eth_getTransactionCount") {
      if (world.failChains?.includes(chain)) return jsonResponse({ error: "boom" }, 500);
      return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "0x" + Number(world.nonce?.[chain] ?? 0).toString(16) });
    }
    if (body.method === "eth_blockNumber") return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "0x100" });
    if (body.method === "eth_getLogs") return jsonResponse({ jsonrpc: "2.0", id: body.id, result: [] });
    if (body.method === "eth_chainId") return jsonResponse({ jsonrpc: "2.0", id: body.id, result: "0x1" });
    return jsonResponse({ jsonrpc: "2.0", id: body.id, result: null });
  };
  return { log, restore: () => { globalThis.fetch = original; } };
}

const CHAIN_HOST_HINT = {
  ethereum: "eth-mainnet",
  base: "base",
  arbitrum: "arb",
  optimism: "optimism",
  polygon: "polygon",
  unichain: "unichain",
  linea: "linea",
  bsc: "bsc",
  avalanche: "avax",
  scroll: "scroll",
};

function rpcEnv() {
  const env = {};
  for (const c of TEN_EVM) env["RPC_URL_" + c.toUpperCase()] = "https://rpc.test/" + c;
  return env;
}

test("watcherTick records signals on all 10 EVM chains plus XRPL, Stellar and TRON, and persists state", async (t) => {
  const world = { nonce: {}, xrpl: ["X1"], stellar: ["S1"], tron: ["T1"] };
  for (const c of TEN_EVM) world.nonce[c] = 5;
  const f = installFetch(world);
  t.after(f.restore);
  const kv = memoryKv({
    "mirrors.json": [
      mirror(EVM_WALLET, TEN_EVM),
      mirror(XRPL_WALLET, ["xrpl"]),
      mirror(STELLAR_WALLET, ["stellar"]),
      mirror(TRON_WALLET, ["tron"]),
      mirror(SOLANA_WALLET, ["solana"]),
    ],
  });
  const env = rpcEnv();

  // Tick 1: baseline only, nothing queued.
  assert.equal(await watcherTick(kv, env), 0);
  assert.deepEqual(await kv.get("mirror-queue.json"), null ?? []);
  const state1 = await kv.get("watcher-state.json");
  for (const c of TEN_EVM) assert.equal(state1[c + ":" + getAddress(EVM_WALLET)], 5, c);
  assert.equal(state1["xrpl:" + XRPL_WALLET], "X1");
  assert.equal(state1["stellar:" + STELLAR_WALLET], "s1");
  assert.equal(state1["tron:" + TRON_WALLET], "t1");
  assert.ok(!Object.keys(state1).some((k) => k.includes(SOLANA_WALLET)));

  // Tick 2: no change, still nothing queued.
  assert.equal(await watcherTick(kv, env), 0);

  // Tick 3: new activity everywhere.
  for (const c of TEN_EVM) world.nonce[c] = 6;
  world.xrpl = ["X2", "X1"];
  world.stellar = ["S2", "S1"];
  world.tron = ["T2", "T1"];
  assert.equal(await watcherTick(kv, env), 13);
  const queue = await kv.get("mirror-queue.json");
  assert.deepEqual(queue.filter((q) => q.alphaWallet.startsWith("0x")).map((q) => q.chain).sort(), [...TEN_EVM].sort());
  const byChain = Object.fromEntries(queue.map((q) => [q.chain, q]));
  assert.equal(byChain.xrpl.alphaWallet, XRPL_WALLET);
  assert.equal(byChain.xrpl.txHash, "X2");
  assert.equal(byChain.xrpl.executionMode, "paper");
  assert.equal(byChain.stellar.executionMode, "paper");
  assert.equal(byChain.tron.executionMode, "paper");
  assert.equal(byChain.tron.txHash, "t2");
  assert.ok(queue.every((q) => q.status === "queued"));

  // Tick 4: same activity again -> no duplicates.
  assert.equal(await watcherTick(kv, env), 0);
  assert.equal((await kv.get("mirror-queue.json")).length, 13);
});

test("watcherTick isolates a failing chain and keeps other chains recording", async (t) => {
  const world = { nonce: {}, failChains: [] };
  for (const c of TEN_EVM) world.nonce[c] = 1;
  const f = installFetch(world);
  t.after(f.restore);
  const kv = memoryKv({ "mirrors.json": [mirror(EVM_WALLET, TEN_EVM)] });
  const env = rpcEnv();
  await watcherTick(kv, env);
  world.failChains = ["polygon"];
  for (const c of TEN_EVM) world.nonce[c] = 2;
  const queued = await watcherTick(kv, env);
  assert.equal(queued, 9);
  const chains = (await kv.get("mirror-queue.json")).map((q) => q.chain);
  assert.ok(!chains.includes("polygon"));
  // Polygon baseline unchanged, so its missed activity is picked up once it recovers.
  assert.equal((await kv.get("watcher-state.json"))["polygon:" + getAddress(EVM_WALLET)], 1);
  world.failChains = [];
  assert.equal(await watcherTick(kv, env), 1);
});

test("watcherTick stays bounded: max pairs per tick with a rotating cursor", async (t) => {
  const world = { nonce: {} };
  for (const c of TEN_EVM) world.nonce[c] = 1;
  const f = installFetch(world);
  t.after(f.restore);
  const kv = memoryKv({ "mirrors.json": [mirror(EVM_WALLET, TEN_EVM)] });
  await watcherTick(kv, rpcEnv(), { maxPairs: 4 });
  const s1 = await kv.get("watcher-state.json");
  const seen1 = TEN_EVM.filter((c) => s1[c + ":" + getAddress(EVM_WALLET)] !== undefined);
  assert.equal(seen1.length, 4);
  await watcherTick(kv, rpcEnv(), { maxPairs: 4 });
  await watcherTick(kv, rpcEnv(), { maxPairs: 4 });
  const s3 = await kv.get("watcher-state.json");
  const seen3 = TEN_EVM.filter((c) => s3[c + ":" + getAddress(EVM_WALLET)] !== undefined);
  assert.equal(seen3.length, 10);
});

// ---------------------------------------------------------------- execution-mode safety

test("keeper never executes live on-chain outside Base/Arbitrum/Optimism; other chains record paper/pending_chain", async (t) => {
  const f = installFetch({ nonce: {} });
  t.after(f.restore);
  const chains = ["polygon", "unichain", "linea", "bsc", "avalanche", "scroll", "ethereum", "xrpl", "stellar", "tron"];
  const walletFor = (c) => (c === "xrpl" ? XRPL_WALLET : c === "stellar" ? STELLAR_WALLET : c === "tron" ? TRON_WALLET : EVM_WALLET);
  // Owner wallet keeps live mirrors eligible without a Stripe lookup.
  const owner = { userAddress: "0x1A3Fb6EEbee78003d0140ebD4B46Fe0ebd22C45c" };
  const mirrors = chains.flatMap((c) => [mirror(walletFor(c), [c], "live", owner), mirror(walletFor(c), [c], "paper")]);
  const queue = chains.map((c, i) => ({
    id: "mq-" + i, alphaWallet: walletFor(c), chain: c, newTransfers: 1, timestamp: new Date().toISOString(), status: "queued",
  }));
  const kv = memoryKv({ "mirrors.json": mirrors, "mirror-queue.json": queue, "subscriptions.json": [] });
  // A keeper key is present, but it must never be used off the live allowlist.
  const env = { ...rpcEnv(), NETWORK_MODE: "mainnet", MIRROR_KEEPER_PRIVATE_KEY: "0x" + "1".repeat(64),
    NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2: "0x" + "c".repeat(40) };
  await keeperTick(kv, env);
  const execs = await kv.get("mirror-executions.json");
  assert.equal(execs.filter((e) => e.mode === "live").length, chains.length);
  assert.equal(execs.filter((e) => e.mode === "paper").length, chains.length);
  for (const ex of execs) {
    assert.ok(!ex.txHash, ex.chain + " must not submit a tx");
    assert.ok(["simulated", "pending_chain"].includes(ex.status), ex.chain + " " + ex.mode + " " + ex.status);
    if (ex.mode === "paper") assert.equal(ex.status, "simulated", ex.chain);
    if (ex.mode === "live") assert.equal(ex.status, "pending_chain", ex.chain);
  }
  const sent = f.log.filter((u) => !u.includes("price"));
  assert.ok(!sent.some((u) => u.includes("sendRawTransaction")));
});

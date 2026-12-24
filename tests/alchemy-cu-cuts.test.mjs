import assert from "node:assert/strict";
import test from "node:test";

import {
  BLOCK_TIMESTAMP_KV_PREFIX,
  clearBlockTimestampMemoryCache,
  fillMissingBlockTimestamps,
} from "../lib/indexer/shared/alchemy-transfers.mjs";
import {
  TRANSFER_CURSOR_KV_PREFIX,
  alchemyIncrementalTokenTransfers,
  transferCursorKey,
} from "../lib/indexer/shared/alchemy-transfer-cursor.mjs";
import {
  alchemyChainFromUrl,
  blockHeaderRpcUrls,
} from "../lib/indexer/shared/rpc-endpoints.mjs";
import { alchemyGetTokenTransfers } from "../workers/indexer/alchemy-tokentx.mjs";

const ALCHEMY_OP = "https://opt-mainnet.g.alchemy.com/v2/test-key";
const WALLET = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";

function memoryKv(initial = {}) {
  const store = new Map(Object.entries(initial));
  const kv = {
    store,
    reads: 0,
    writes: [],
    async get(key, type) {
      kv.reads++;
      if (!store.has(key)) return null;
      const raw = store.get(key);
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key, value, options) {
      kv.writes.push({ key, value, options });
      store.set(key, value);
    },
  };
  return kv;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function missingTsRow(blockNum, hash = "0xabc") {
  return { hash, blockNum, from: OTHER, to: WALLET, metadata: null };
}

// ---------------------------------------------------------------------------
// (a) Block timestamps off Alchemy
// ---------------------------------------------------------------------------

test("block header RPC list prefers configured non-Alchemy RPC, then public, with Alchemy last", () => {
  assert.equal(alchemyChainFromUrl(ALCHEMY_OP), "optimism");
  assert.equal(alchemyChainFromUrl("https://base-mainnet.g.alchemy.com/v2/k"), "base");
  assert.equal(alchemyChainFromUrl("https://mainnet.optimism.io"), null);

  const urls = blockHeaderRpcUrls("optimism", { RPC_URL_OPTIMISM: "https://rpc.example.org" }, ALCHEMY_OP);
  assert.equal(urls[0], "https://rpc.example.org");
  assert.ok(urls.includes("https://mainnet.optimism.io"));
  assert.equal(urls.at(-1), ALCHEMY_OP);

  const alchemyConfigured = blockHeaderRpcUrls("base", { RPC_URL_BASE: "https://base-mainnet.g.alchemy.com/v2/k", ALCHEMY_API_KEY: "k" }, null);
  assert.ok(!alchemyConfigured.slice(0, -1).some((u) => u.includes("alchemy.com")));
  assert.equal(alchemyConfigured.at(-1), "https://base-mainnet.g.alchemy.com/v2/k");
});

test("missing timestamps are resolved from public RPC, not Alchemy", async () => {
  clearBlockTimestampMemoryCache();
  const hosts = [];
  const fetchImpl = async (url, init) => {
    hosts.push(new URL(url).host);
    const batch = JSON.parse(init.body);
    assert.ok(Array.isArray(batch));
    return jsonResponse(batch.map((req) => ({
      jsonrpc: "2.0",
      id: req.id,
      result: { timestamp: "0x" + (1_700_000_000 + Number.parseInt(req.params[0], 16)).toString(16) },
    })));
  };
  const rows = [missingTsRow("0x10", "0x1"), missingTsRow("0x11", "0x2"), missingTsRow("0x10", "0x3")];
  await fillMissingBlockTimestamps(ALCHEMY_OP, rows, { fetchImpl });
  assert.deepEqual(hosts, ["mainnet.optimism.io"]);
  assert.equal(rows[0].metadata.blockTimestamp, new Date((1_700_000_000 + 16) * 1000).toISOString());
  assert.equal(rows[1].metadata.blockTimestamp, new Date((1_700_000_000 + 17) * 1000).toISOString());
  assert.equal(rows[2].metadata.blockTimestamp, rows[0].metadata.blockTimestamp);
});

test("falls back to the next public RPC and only then to Alchemy", async () => {
  clearBlockTimestampMemoryCache();
  const hosts = [];
  const fetchImpl = async (url, init) => {
    const host = new URL(url).host;
    hosts.push(host);
    if (host === "mainnet.optimism.io") return jsonResponse({ error: "down" }, 503);
    const batch = JSON.parse(init.body);
    if (host === "optimism-rpc.publicnode.com") {
      return jsonResponse(batch.map((req) => ({ id: req.id, result: null })));
    }
    return jsonResponse(batch.map((req) => ({ id: req.id, result: { timestamp: "0x6553f100" } })));
  };
  const rows = [missingTsRow("0x20")];
  await fillMissingBlockTimestamps(ALCHEMY_OP, rows, { fetchImpl });
  assert.deepEqual(hosts, ["mainnet.optimism.io", "optimism-rpc.publicnode.com", "opt-mainnet.g.alchemy.com"]);
  assert.equal(rows[0].metadata.blockTimestamp, new Date(0x6553f100 * 1000).toISOString());
});

test("KV timestamp cache: miss writes with a long TTL, hit avoids every RPC, cold start reads KV", async () => {
  clearBlockTimestampMemoryCache();
  const kv = memoryKv();
  let rpcCalls = 0;
  const fetchImpl = async (_url, init) => {
    rpcCalls++;
    const batch = JSON.parse(init.body);
    return jsonResponse(batch.map((req) => ({ id: req.id, result: { timestamp: "0x6553f100" } })));
  };

  const first = [missingTsRow("0x30")];
  await fillMissingBlockTimestamps(ALCHEMY_OP, first, { fetchImpl, kv });
  assert.equal(rpcCalls, 1);
  const key = BLOCK_TIMESTAMP_KV_PREFIX + "optimism:0x30";
  assert.ok(kv.store.has(key));
  const write = kv.writes.find((w) => w.key === key);
  assert.ok(write.options.expirationTtl >= 30 * 24 * 3600);

  // Warm memory cache.
  const second = [missingTsRow("0x30")];
  await fillMissingBlockTimestamps(ALCHEMY_OP, second, { fetchImpl, kv });
  assert.equal(rpcCalls, 1);
  assert.equal(second[0].metadata.blockTimestamp, first[0].metadata.blockTimestamp);

  // Simulated cold start: memory cleared, KV still has the timestamp.
  clearBlockTimestampMemoryCache();
  const third = [missingTsRow("0x30")];
  await fillMissingBlockTimestamps(ALCHEMY_OP, third, { fetchImpl, env: { DATA_KV: kv } });
  assert.equal(rpcCalls, 1);
  assert.equal(third[0].metadata.blockTimestamp, first[0].metadata.blockTimestamp);

  // Cold start with empty KV fetches once and repopulates KV.
  clearBlockTimestampMemoryCache();
  const empty = memoryKv();
  const fourth = [missingTsRow("0x31")];
  await fillMissingBlockTimestamps(ALCHEMY_OP, fourth, { fetchImpl, kv: empty });
  assert.equal(rpcCalls, 2);
  assert.ok(empty.store.has(BLOCK_TIMESTAMP_KV_PREFIX + "optimism:0x31"));
});

test("rows that already carry metadata never trigger block lookups", async () => {
  clearBlockTimestampMemoryCache();
  let calls = 0;
  const rows = [{ blockNum: "0x1", metadata: { blockTimestamp: "2026-12-01T00:00:00.000Z" } }];
  await fillMissingBlockTimestamps(ALCHEMY_OP, rows, { fetchImpl: async () => { calls++; return jsonResponse([]); } });
  assert.equal(calls, 0);
});

// ---------------------------------------------------------------------------
// (b) Incremental fromBlock cursors
// ---------------------------------------------------------------------------

function tx(block, hash, dir = "in", ts = true) {
  return {
    hash,
    uniqueId: hash + ":erc20",
    from: dir === "in" ? OTHER : WALLET,
    to: dir === "in" ? WALLET : OTHER,
    asset: "USDC",
    category: "erc20",
    blockNum: "0x" + block.toString(16),
    rawContract: { value: "0x1", address: "0xtoken", decimal: "0x6" },
    metadata: ts ? { blockTimestamp: new Date(1_790_000_000_000 + block * 2000).toISOString() } : null,
  };
}

/** Fake Alchemy Transfers API over an in-memory ledger, recording each request. */
function fakeAlchemy(ledger, log, { pageSize = 1000 } = {}) {
  return async (url, init) => {
    const host = new URL(url).host;
    const parsed = JSON.parse(init.body);
    const body = Array.isArray(parsed) ? parsed[0] : parsed;
    if (body.method === "eth_blockNumber") {
      log.push({ host, method: "eth_blockNumber" });
      return jsonResponse({ jsonrpc: "2.0", id: 1, result: "0x" + ledger.head.toString(16) });
    }
    if (body.method === "eth_getBlockByNumber") {
      log.push({ host, method: "eth_getBlockByNumber" });
      const batch = Array.isArray(parsed) ? parsed : [parsed];
      return jsonResponse(batch.map((req) => ({ id: req.id, result: { timestamp: "0x6ab00000" } })));
    }
    assert.equal(body.method, "alchemy_getAssetTransfers");
    const p = body.params[0];
    log.push({ host, method: body.method, params: p });
    const dir = p.toAddress ? "in" : "out";
    const from = Number.parseInt(p.fromBlock ?? "0x0", 16);
    const to = p.toBlock === "latest" || !p.toBlock ? Infinity : Number.parseInt(p.toBlock, 16);
    let rows = ledger[dir].filter((r) => {
      const b = Number.parseInt(r.blockNum, 16);
      return b >= from && b <= to;
    });
    rows.sort((a, b) => Number.parseInt(a.blockNum, 16) - Number.parseInt(b.blockNum, 16));
    if (p.order === "desc") rows.reverse();
    const max = Math.min(Number.parseInt(p.maxCount, 16), pageSize);
    const offset = p.pageKey ? Number(p.pageKey) : 0;
    const page = rows.slice(offset, offset + max);
    const next = offset + max < rows.length ? String(offset + max) : undefined;
    return jsonResponse({ result: { transfers: page.map((r) => ({ ...r })), ...(next ? { pageKey: next } : {}) } });
  };
}

const common = {
  category: ["erc20"],
  withMetadata: true,
  excludeZeroValue: true,
};

test("incremental cursor: first run is a full fetch, later runs only scan from the cursor with reorg overlap", async () => {
  const kv = memoryKv();
  const ledger = {
    head: 10_000,
    in: [tx(100, "0xa1"), tx(5_000, "0xa2"), tx(9_900, "0xa3")],
    out: [tx(6_000, "0xb1", "out")],
  };
  const log = [];
  const fetchImpl = fakeAlchemy(ledger, log);
  const run = () => alchemyIncrementalTokenTransfers({
    baseUrl: ALCHEMY_OP,
    chainKey: "optimism",
    address: WALLET,
    common,
    limit: 200,
    maxPages: 2,
    pageSize: 200,
    kv,
    options: { fetchImpl, getHeadBlock: async () => ledger.head },
  });

  const first = await run();
  assert.equal(first.stats.cached, false);
  assert.equal(first.stats.in.mode, "full");
  assert.deepEqual(first.inbound.map((r) => r.hash), ["0xa3", "0xa2", "0xa1"]);
  assert.deepEqual(first.outbound.map((r) => r.hash), ["0xb1"]);
  const key = transferCursorKey("optimism", WALLET);
  assert.ok(key.startsWith(TRANSFER_CURSOR_KV_PREFIX));
  let state = JSON.parse(kv.store.get(key));
  assert.equal(state.in.cursor, 10_000);
  assert.equal(state.out.cursor, 10_000);

  // New activity after the first run, plus chain head advances.
  ledger.in.push(tx(10_500, "0xa4"));
  ledger.head = 11_000;
  log.length = 0;

  const second = await run();
  assert.equal(second.stats.cached, true);
  assert.equal(second.stats.in.mode, "incremental");
  const transferCalls = log.filter((c) => c.method === "alchemy_getAssetTransfers");
  assert.equal(transferCalls.length, 2, "one incremental page per direction");
  for (const call of transferCalls) {
    assert.equal(call.params.order, "asc");
    // optimism overlap is 150 blocks: fromBlock = 10000 - 150 + 1
    assert.equal(call.params.fromBlock, "0x" + (10_000 - 150 + 1).toString(16));
  }
  assert.deepEqual(second.inbound.map((r) => r.hash), ["0xa4", "0xa3", "0xa2", "0xa1"]);
  assert.deepEqual(second.outbound.map((r) => r.hash), ["0xb1"]);
  state = JSON.parse(kv.store.get(key));
  assert.equal(state.in.cursor, 11_000);

  // Third run with no new activity: cached rows survive, nothing duplicated.
  log.length = 0;
  const third = await run();
  assert.deepEqual(third.inbound.map((r) => r.hash), ["0xa4", "0xa3", "0xa2", "0xa1"]);
  assert.equal(log.filter((c) => c.method === "alchemy_getAssetTransfers").length, 2);
});

test("incremental merge dedupes overlap rows and drops reorged-out transfers inside the overlap", async () => {
  const kv = memoryKv();
  const ledger = {
    head: 20_000,
    in: [tx(19_000, "0xc1"), tx(19_950, "0xc2")],
    out: [],
  };
  const log = [];
  const fetchImpl = fakeAlchemy(ledger, log);
  const run = () => alchemyIncrementalTokenTransfers({
    baseUrl: ALCHEMY_OP,
    chainKey: "optimism",
    address: WALLET,
    common,
    limit: 200,
    maxPages: 2,
    pageSize: 200,
    kv,
    options: { fetchImpl, getHeadBlock: async () => ledger.head },
  });
  await run();

  // Reorg: 0xc2 (block 19950, inside the 150-block overlap of cursor 20000) disappears,
  // replaced by 0xc3. 0xc1 is outside the overlap and stays from cache.
  ledger.in = [tx(19_000, "0xc1"), tx(19_960, "0xc3")];
  ledger.head = 20_100;
  const second = await run();
  assert.deepEqual(second.inbound.map((r) => r.hash), ["0xc3", "0xc1"]);
});

test("incremental scan that cannot finish advances the cursor only through fully covered blocks", async () => {
  const kv = memoryKv();
  const ledger = { head: 1_000, in: [tx(10, "0xd0")], out: [] };
  const log = [];
  // Each page holds 2 rows.
  const fetchImpl = fakeAlchemy(ledger, log, { pageSize: 2 });
  const run = (maxScanPages) => alchemyIncrementalTokenTransfers({
    baseUrl: ALCHEMY_OP,
    chainKey: "optimism",
    address: WALLET,
    common,
    limit: 50,
    maxPages: 2,
    pageSize: 2,
    kv,
    options: { fetchImpl, getHeadBlock: async () => ledger.head },
    maxScanPages,
  });
  await run(3);
  const key = transferCursorKey("optimism", WALLET);
  let state = JSON.parse(kv.store.get(key));
  assert.equal(state.in.cursor, 1_000);

  // 7 new rows in distinct blocks; one scan page = 2 rows, maxScanPages 2 => 4 rows read.
  for (let i = 1; i <= 7; i++) ledger.in.push(tx(1_000 + i * 10, "0xd" + i));
  ledger.head = 1_200;
  const second = await run(2);
  assert.equal(second.stats.in.mode, "incremental");
  state = JSON.parse(kv.store.get(key));
  // Rows read: overlap none new before 1000, then blocks 1010, 1020, 1030, 1040. Highest 1040 may be partial: cursor 1039.
  assert.equal(state.in.cursor, 1_039);
  const hashes = second.inbound.map((r) => r.hash);
  for (const h of ["0xd0", "0xd1", "0xd2", "0xd3", "0xd4"]) assert.ok(hashes.includes(h), h);

  // Next run continues and completes.
  const third = await run(5);
  state = JSON.parse(kv.store.get(key));
  assert.equal(state.in.cursor, 1_200);
  assert.deepEqual(third.inbound.map((r) => r.hash), ["0xd7", "0xd6", "0xd5", "0xd4", "0xd3", "0xd2", "0xd1", "0xd0"]);
});

test("a larger requested limit than a truncated cache triggers a fresh full fetch", async () => {
  const kv = memoryKv();
  const ledger = {
    head: 5_000,
    in: [tx(100, "0xe1"), tx(200, "0xe2"), tx(300, "0xe3"), tx(400, "0xe4")],
    out: [],
  };
  const log = [];
  const fetchImpl = fakeAlchemy(ledger, log);
  const run = (limit) => alchemyIncrementalTokenTransfers({
    baseUrl: ALCHEMY_OP,
    chainKey: "optimism",
    address: WALLET,
    common,
    limit,
    maxPages: 1,
    pageSize: limit,
    kv,
    options: { fetchImpl, getHeadBlock: async () => ledger.head },
  });
  const small = await run(2);
  assert.deepEqual(small.inbound.map((r) => r.hash), ["0xe4", "0xe3"]);
  const bigger = await run(4);
  assert.equal(bigger.stats.in.mode, "full");
  assert.deepEqual(bigger.inbound.map((r) => r.hash), ["0xe4", "0xe3", "0xe2", "0xe1"]);
});

test("indexer token transfer fetch uses the KV cursor and keeps public RPC for timestamps", async () => {
  clearBlockTimestampMemoryCache();
  const kv = memoryKv();
  const ledger = {
    head: 30_000,
    in: [tx(29_000, "0xf1", "in", false), tx(29_500, "0xf2", "in", false)],
    out: [tx(29_100, "0xf3", "out", false)],
  };
  const log = [];
  const fetchImpl = fakeAlchemy(ledger, log);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const env = { ALCHEMY_API_KEY: "test-key", DATA_KV: kv };
    const first = await alchemyGetTokenTransfers("optimism", WALLET, 200, env);
    assert.deepEqual(first.map((r) => r.hash), ["0xf2", "0xf3", "0xf1"]);
    assert.ok(first.every((r) => r.timeStamp > 0), "timestamps filled");
    assert.ok(kv.store.has(transferCursorKey("optimism", WALLET)));
    const tsHosts = log.filter((c) => c.method === "eth_getBlockByNumber").map((c) => c.host);
    assert.ok(tsHosts.length > 0);
    assert.ok(tsHosts.every((h) => !h.includes("alchemy.com")), tsHosts.join(","));

    ledger.head = 30_500;
    ledger.in.push(tx(30_200, "0xf4", "in", false));
    log.length = 0;
    clearBlockTimestampMemoryCache();
    const second = await alchemyGetTokenTransfers("optimism", WALLET, 200, env);
    assert.deepEqual(second.map((r) => r.hash), ["0xf4", "0xf2", "0xf3", "0xf1"]);
    const calls = log.filter((c) => c.method === "alchemy_getAssetTransfers");
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.params.order === "asc"));
    assert.ok(calls.every((c) => c.params.fromBlock !== "0x0"));
    // Cached timestamps came from KV after the memory cache was cleared.
    assert.equal(log.filter((c) => c.method === "eth_getBlockByNumber").length, 1, "only the new block is looked up");

    // Opt-out flag restores the full desc fetch.
    log.length = 0;
    await alchemyGetTokenTransfers("optimism", WALLET, 200, { ...env, ALCHEMY_INCREMENTAL_TRANSFERS: "0" });
    const full = log.filter((c) => c.method === "alchemy_getAssetTransfers");
    assert.ok(full.every((c) => c.params.fromBlock === "0x0" && c.params.order === "desc"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("without KV the indexer keeps the original full descending fetch", async () => {
  const ledger = { head: 100, in: [tx(50, "0x91")], out: [] };
  const log = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fakeAlchemy(ledger, log);
  try {
    const rows = await alchemyGetTokenTransfers("optimism", WALLET, 200, { ALCHEMY_API_KEY: "test-key" });
    assert.deepEqual(rows.map((r) => r.hash), ["0x91"]);
    const calls = log.filter((c) => c.method === "alchemy_getAssetTransfers");
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.params.fromBlock === "0x0" && c.params.order === "desc"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

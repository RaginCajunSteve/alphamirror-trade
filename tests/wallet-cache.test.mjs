import assert from "node:assert/strict";
import test from "node:test";
import {
  getCachedWalletEnrichment,
  walletEnrichCacheKey,
  WALLET_ENRICH_FRESH_MS,
  WALLET_ENRICH_TTL_SECONDS,
} from "../lib/indexer/wallet-cache.ts";

const minute = 60_000;
const addr = "0xAbCdEf0123456789012345678901234567890123";
const chains = ["ethereum", "base"];
const expectedKey = "wallet-enrich:0xabcdef0123456789012345678901234567890123:base,ethereum";

function fixture() {
  let time = Date.UTC(2026, 0, 1);
  const rows = new Map();
  const reads = [];
  const writes = [];
  const calls = [];
  const pending = [];
  const kv = {
    async get(key, type) {
      reads.push({ key, type });
      return rows.has(key) ? JSON.parse(rows.get(key)) : null;
    },
    async put(key, value, options) {
      writes.push({ key, options });
      rows.set(key, value);
    },
  };
  const now = () => time;
  async function compute(address, ch) {
    calls.push({ address, ch });
    return {
      address,
      activity: ch.map((chain) => ({ chain, txCount: calls.length })),
      swapActivity: ch.map((chain) => ({
        chain,
        recentTransfers: 2,
        dexSwaps: calls.length,
        blocksScanned: 2000,
      })),
      totalTxCount: calls.length * ch.length,
      recentTransferCount: 2 * ch.length,
      dexSwapCount: calls.length * ch.length,
      live: true,
      swapErrors: [],
    };
  }
  function read(overrides = {}, a = addr, ch = chains) {
    return getCachedWalletEnrichment(a, ch, {
      kv,
      compute,
      now,
      waitUntil: (promise) => pending.push(promise),
      ...overrides,
    });
  }
  return {
    read,
    kv,
    rows,
    reads,
    writes,
    calls,
    pending,
    compute,
    now,
    advance(ms) {
      time += ms;
    },
  };
}

test("walletEnrichCacheKey normalizes address casing and sorts/dedupes chains", () => {
  assert.equal(walletEnrichCacheKey(addr, ["ethereum", "base", "base"]), expectedKey);
  assert.equal(walletEnrichCacheKey(addr.toLowerCase(), ["base", "ethereum"]), expectedKey);
});

test("miss stores 1h TTL and stays fresh for 10 minutes", async () => {
  const f = fixture();
  const first = await f.read();
  assert.equal(first.status, "miss");
  assert.deepEqual(f.reads, [{ key: expectedKey, type: "json" }]);
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].options.expirationTtl, WALLET_ENRICH_TTL_SECONDS);

  f.advance(WALLET_ENRICH_FRESH_MS - 1);
  const hit = await f.read();
  assert.equal(hit.status, "hit");
  assert.deepEqual(hit.data, first.data);
  assert.equal(f.calls.length, 1);
  assert.equal(f.pending.length, 0);
});

test("stale entry returns immediately and refreshes in background via waitUntil", async () => {
  const f = fixture();
  const first = await f.read();
  f.advance(WALLET_ENRICH_FRESH_MS);

  const gate = Promise.withResolvers();
  const compute = async (a, ch) => {
    const fresh = await f.compute(a, ch);
    await gate.promise;
    return fresh;
  };

  const stale = await f.read({ compute });
  assert.equal(stale.status, "stale");
  assert.deepEqual(stale.data, first.data);
  assert.equal(f.pending.length, 1);
  assert.equal(f.writes.length, 1);

  gate.resolve();
  await f.pending[0];

  const refreshed = await f.read();
  assert.equal(refreshed.status, "hit");
  assert.equal(refreshed.data.dexSwapCount, 4);
  assert.equal(f.writes.length, 2);
});

test("stale refresh runs even when waitUntil is absent", async () => {
  const f = fixture();
  await f.read();
  f.advance(15 * minute);

  const stale = await f.read({ waitUntil: undefined });
  assert.equal(stale.status, "stale");
  await new Promise((r) => setImmediate(r));
  assert.equal(f.writes.length, 2);
  assert.equal((await f.read()).status, "hit");
});

test("expired entry (>=60 min) recomputes in foreground", async () => {
  const f = fixture();
  const first = await f.read();
  f.advance(60 * minute);

  const fresh = await f.read();
  assert.equal(fresh.status, "miss");
  assert.notEqual(fresh.data.dexSwapCount, first.data.dexSwapCount);
  assert.equal(f.pending.length, 0);
  assert.equal(f.calls.length, 2);
});

test("bypass skips KV read and replaces cached entry", async () => {
  const f = fixture();
  const first = await f.read();
  f.advance(1000);
  const forced = await f.read({ bypass: true });
  assert.equal(forced.status, "bypass");
  assert.equal(f.reads.length, 1);
  assert.notEqual(forced.data.dexSwapCount, first.data.dexSwapCount);
  assert.equal((await f.read()).status, "hit");
});

for (const failure of ["get", "parse", "put", "no binding"]) {
  test(`${failure} failure gracefully returns computed enrichment`, async () => {
    const f = fixture();
    if (failure === "parse") f.rows.set(expectedKey, "{bad");
    else if (failure !== "no binding") {
      f.kv[failure] = async () => {
        throw new Error(failure);
      };
    }
    const res = await f.read(failure === "no binding" ? { kv: null } : {});
    assert.equal(res.status, "miss");
    assert.equal(res.data.live, true);
    assert.equal(f.calls.length, 1);
  });
}

test("failed background refresh preserves stale data and allows retry", async () => {
  const f = fixture();
  const first = await f.read();
  f.advance(15 * minute);

  const stale = await f.read({
    compute: async () => {
      throw new Error("rpc down");
    },
  });
  assert.equal(stale.status, "stale");
  assert.deepEqual(stale.data, first.data);
  await Promise.allSettled(f.pending);
  assert.equal(f.writes.length, 1);

  const retry = await f.read();
  assert.equal(retry.status, "stale");
  await f.pending[1];
  assert.equal(f.writes.length, 2);
});

test("concurrent misses share one RPC computation per (address, chains)", async () => {
  const f = fixture();
  const gate = Promise.withResolvers();
  const compute = async (a, ch) => {
    await gate.promise;
    return f.compute(a, ch);
  };
  const reqs = [
    f.read({ compute }, addr, ["base", "ethereum"]),
    f.read({ compute }, addr.toLowerCase(), ["ethereum", "base"]),
    f.read({ compute }, "0x1111111111111111111111111111111111111111", ["base"]),
  ];
  gate.resolve();
  const [r1, r2, r3] = await Promise.all(reqs);
  assert.deepEqual(r1.data, r2.data);
  assert.notEqual(r1.data.address, r3.data.address);
  assert.equal(f.calls.length, 2);
});

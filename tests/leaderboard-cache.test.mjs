import assert from "node:assert/strict";
import test from "node:test";
import { getCachedLeaderboard } from "../lib/indexer/leaderboard-cache.ts";

const minute = 60_000;
const key = "leaderboard-cache:90d";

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
  async function compute(window) {
    calls.push(window);
    return {
      window,
      source: "indexer-stub",
      pipeline: ["rpc-enrich"],
      enrichedAt: new Date(time).toISOString(),
      scoredAt: null,
      wallets: [],
    };
  }
  function read(overrides = {}, window = "90d") {
    return getCachedLeaderboard(window, {
      kv, compute, now,
      waitUntil: promise => pending.push(promise),
      ...overrides,
    });
  }
  return {
    read, kv, rows, reads, writes, calls, pending, compute, now,
    advance(ms) { time += ms; },
  };
}

test("miss stores an hour or more of data and stays fresh until five minutes", async () => {
  const f = fixture();
  const first = await f.read();
  assert.equal(first.status, "miss");
  assert.deepEqual(f.reads, [{ key, type: "json" }]);
  assert.equal(f.writes.length, 1);
  assert.ok(f.writes[0].options.expirationTtl >= 3600);
  assert.deepEqual(JSON.parse(f.rows.get(key)), { cachedAt: f.now(), data: first.data });
  f.advance(5 * minute - 1);
  assert.deepEqual(await f.read(), { status: "hit", data: first.data });
  assert.deepEqual(f.calls, ["90d"]);
  assert.equal(f.pending.length, 0);
});

for (const age of [5 * minute, 10 * minute, 60 * minute - 1]) {
  test(`stale at ${age} ms returns before a single background refresh completes`, async () => {
    const f = fixture();
    const first = await f.read();
    f.advance(age);
    const gate = Promise.withResolvers();
    const compute = async window => {
      const fresh = await f.compute(window);
      await gate.promise;
      return fresh;
    };
    const stale = await f.read({ compute });
    assert.deepEqual(stale, { status: "stale", data: first.data });
    assert.equal(f.pending.length, 1);
    assert.equal(f.writes.length, 1);
    gate.resolve();
    await f.pending[0];
    const refreshed = await f.read();
    assert.equal(refreshed.status, "hit");
    assert.equal(refreshed.data.enrichedAt, new Date(f.now()).toISOString());
    assert.deepEqual(f.calls, ["90d", "90d"]);
    assert.equal(f.writes.length, 2);
  });
}

test("stale refresh runs even without waitUntil", async () => {
  const f = fixture();
  const first = await f.read();
  f.advance(10 * minute);
  const gate = Promise.withResolvers();
  const compute = async window => {
    await gate.promise;
    return f.compute(window);
  };
  const stale = await f.read({ waitUntil: undefined, compute });
  assert.deepEqual(stale, { status: "stale", data: first.data });
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.writes.length, 2);
  assert.equal((await f.read()).status, "hit");
});

for (const age of [60, 61]) {
  test(`entry aged ${age} minutes requires foreground recomputation`, async () => {
    const f = fixture();
    const first = await f.read();
    f.advance(age * minute);
    const fresh = await f.read();
    assert.equal(fresh.status, "miss");
    assert.notDeepEqual(fresh.data, first.data);
    assert.equal(f.writes.length, 2);
    assert.equal(f.pending.length, 0);
    assert.equal(f.calls.length, 2);
  });
}

test("bypass skips the read and replaces fresh data", async () => {
  const f = fixture();
  const first = await f.read();
  f.advance(1);
  const fresh = await f.read({ bypass: true });
  assert.equal(f.reads.length, 1);
  assert.equal(fresh.status, "bypass");
  assert.notDeepEqual(fresh.data, first.data);
  assert.deepEqual(await f.read(), { status: "hit", data: fresh.data });
  assert.equal(f.calls.length, 2);
});

for (const failure of ["get", "parse", "put", "no binding"]) {
  test(`${failure} failure still returns the computed data`, async () => {
    const f = fixture();
    if (failure === "parse") f.rows.set(key, "{");
    else if (failure !== "no binding") f.kv[failure] = async () => { throw Error(failure); };
    const result = await f.read(failure === "no binding" ? { kv: null } : {});
    assert.equal(result.status, "miss");
    assert.equal(result.data.enrichedAt, new Date(f.now()).toISOString());
    assert.deepEqual(f.calls, ["90d"]);
  });
}

test("failed background refresh preserves stale data and allows retry", async () => {
  const f = fixture();
  const first = await f.read();
  f.advance(10 * minute);
  const stale = await f.read({ compute: async () => { throw Error("compute"); } });
  assert.deepEqual(stale, { status: "stale", data: first.data });
  await Promise.allSettled(f.pending);
  assert.equal(f.writes.length, 1);
  assert.deepEqual(await f.read(), stale);
  await f.pending[1];
  assert.equal(f.writes.length, 2);
});

test("concurrent misses share a computation only within their window", async () => {
  const f = fixture();
  const gate = Promise.withResolvers();
  const compute = async window => {
    await gate.promise;
    return f.compute(window);
  };
  const requests = ["90d", "30d", "90d"].map(window => f.read({ compute }, window));
  gate.resolve();
  const [first, other, duplicate] = await Promise.all(requests);
  assert.deepEqual(first, duplicate);
  assert.equal(first.data.window, "90d");
  assert.equal(other.data.window, "30d");
  assert.deepEqual(f.calls.sort(), ["30d", "90d"]);
  assert.deepEqual([...f.rows.keys()].sort(), ["leaderboard-cache:30d", key]);
});

import assert from "node:assert/strict";
import test from "node:test";
import * as libRpc from "../lib/indexer/rpc-client.ts";
import * as workerRpc from "../workers/indexer/rpc-client.mjs";
import * as libLogs from "../lib/indexer/chunked-logs.ts";
import * as workerLogs from "../workers/indexer/chunked-logs.mjs";

// Independent snapshots of the provider order before the shared implementation.
const libDefaults = {
  ethereum: ["https://ethereum.publicnode.com"],
  base: ["https://base.drpc.org", "https://mainnet.base.org"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
  polygon: ["https://polygon-rpc.com", "https://polygon-bor-rpc.publicnode.com"],
  unichain: ["https://mainnet.unichain.org"],
  linea: ["https://rpc.linea.build"],
  blast: ["https://blast.api.pocket.network"],
  optimism: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"],
  bsc: ["https://bsc-dataseed.binance.org", "https://bsc-rpc.publicnode.com"],
  avalanche: ["https://api.avax.network/ext/bc/C/rpc", "https://avalanche-c-chain-rpc.publicnode.com"],
  scroll: ["https://rpc.scroll.io", "https://scroll-rpc.publicnode.com"],
};

const workerDefaults = {
  ethereum: ["https://ethereum.publicnode.com", "https://rpc.ankr.com/eth"],
  base: ["https://base-rpc.publicnode.com", "https://base.drpc.org", "https://mainnet.base.org"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com", "https://arbitrum.publicnode.com"],
  polygon: ["https://polygon-rpc.com", "https://polygon.llamarpc.com", "https://polygon-bor-rpc.publicnode.com"],
  unichain: ["https://mainnet.unichain.org", "https://unichain.drpc.org"],
  linea: ["https://rpc.linea.build", "https://linea.drpc.org"],
  blast: ["https://blast.api.pocket.network"],
  optimism: ["https://mainnet.optimism.io", "https://optimism.llamarpc.com", "https://optimism-rpc.publicnode.com"],
  bsc: ["https://bsc-dataseed.binance.org", "https://bsc-rpc.publicnode.com", "https://rpc.ankr.com/bsc"],
  avalanche: ["https://api.avax.network/ext/bc/C/rpc", "https://avalanche-c-chain-rpc.publicnode.com"],
  scroll: ["https://rpc.scroll.io", "https://scroll-rpc.publicnode.com"],
};

for (const [name, rpc, defaults, timeout] of [
  ["lib", libRpc, libDefaults, 8_000],
  ["worker", workerRpc, workerDefaults, 12_000],
]) {
  test(`${name} preserves provider order and chain-specific overrides`, () => {
    const custom = "https://custom.invalid";
    const generic = "https://generic.invalid";
    const ankr = "https://rpc.ankr.com/example";
    for (const [chain, urls] of Object.entries(defaults)) {
      const key = `RPC_URL_${chain.toUpperCase()}`;
      assert.deepEqual(rpc.rpcUrlsFor(chain), urls);
      assert.deepEqual(rpc.rpcUrlsFor(chain, { RPC_URL: generic }), chain === "base" ? [generic, ...urls] : urls);
      assert.deepEqual(rpc.rpcUrlsFor(chain, { RPC_URL: generic, [key]: custom }), [custom, ...urls]);
      assert.deepEqual(rpc.rpcUrlsFor(chain, { [key]: ankr }), name === "lib" ? [...urls, ankr] : [ankr, ...urls]);
      for (const host of ["1rpc.io", "llamarpc.com", "publicnode.com", "blastapi.io", "meowrpc.com"]) {
        const last = `https://example.${host}`;
        assert.deepEqual(rpc.rpcUrlsFor(chain, { [key]: last }), [...urls, last]);
      }
    }
    assert.deepEqual(rpc.rpcUrlsFor("base", { RPC_URL_BASE: "https://mainnet.base.org" }),
      ["https://mainnet.base.org", ...defaults.base.slice(0, -1)]);
    assert.deepEqual(rpc.rpcUrlsFor("scroll", { RPC_URL_SCROLL: defaults.scroll[1] }), defaults.scroll);
  });

  test(`${name} preserves transport timeouts and cache keys`, () => {
    rpc.clearRpcClientCache();
    const original = rpc.getRpcClient("base");
    for (const { config } of original.transport.transports) {
      assert.equal(config.timeout, timeout);
      assert.equal(config.retryCount, 1);
    }
    assert.equal(rpc.getRpcClient("base", {}, timeout), original);
    const changed = rpc.getRpcClient("base", {}, 500);
    assert.equal(changed === original, name === "worker");
    assert.equal(changed.transport.transports[0].config.timeout, name === "worker" ? timeout : 500);
    assert.notEqual(rpc.getRpcClient("base", { RPC_URL: "https://custom.invalid" }), original);
    rpc.clearRpcClientCache();
    assert.notEqual(rpc.getRpcClient("base"), original);
  });
}

for (const [chain, size, libDelay, workerDelay] of [["base", 45n, 60, 150], ["bsc", 3_000n, 30, 60]]) {
  test(`${chain} scans newest first with each wrapper's delay and worker callbacks`, async (t) => {
    const delays = [];
    t.mock.method(globalThis, "setTimeout", (fn, ms) => {
      delays.push(ms);
      fn();
    });
    const client = { getLogs: async (query) => [query] };
    const filter = { address: "mock" };
    const end = size + 10n;
    const expected = [
      { ...filter, fromBlock: 10n, toBlock: end },
      { ...filter, fromBlock: 1n, toBlock: 9n },
    ];
    const args = [client, filter, 1n, end, chain];
    const callbacks = [];
    assert.deepEqual(await libLogs.fetchLogsChunked(...args), expected);
    assert.deepEqual(await workerLogs.fetchLogsChunked(...args, {
      onChunk: (batch, range) => callbacks.push([batch, range]),
    }), expected);
    assert.deepEqual(delays, [libDelay, workerDelay]);
    assert.deepEqual(callbacks, [
      [[expected[0]], { chunkStart: 10n, chunkEnd: end, chunks: 0 }],
      [[expected[1]], { chunkStart: 1n, chunkEnd: 9n, chunks: 1 }],
    ]);
    assert.deepEqual(await workerLogs.fetchLogsChunked(...args, { onChunk: async () => false }), [expected[0]]);
    assert.deepEqual(delays, [libDelay, workerDelay]);
  });
}

test("only the worker warns for skipped chunks, and both stop after six consecutive failures", async (t) => {
  t.mock.method(globalThis, "setTimeout", (fn) => fn());
  const warn = t.mock.method(console, "warn", () => {});
  const getLogs = t.mock.fn(async () => { throw new Error("unavailable"); });
  for (const logs of [libLogs, workerLogs]) {
    getLogs.mock.resetCalls();
    assert.deepEqual(await logs.fetchLogsChunked({ getLogs }, {}, 1n, 500n, "base"), []);
    assert.equal(getLogs.mock.callCount(), 6);
    assert.equal(warn.mock.callCount(), logs === workerLogs ? 6 : 0);
  }
});

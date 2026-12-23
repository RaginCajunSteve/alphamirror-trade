import assert from "node:assert/strict";
import test from "node:test";
import * as libRpc from "../lib/indexer/rpc-client.ts";
import * as workerRpc from "../workers/indexer/rpc-client.mjs";
import * as libLogs from "../lib/indexer/chunked-logs.ts";
import * as workerLogs from "../workers/indexer/chunked-logs.mjs";
import {
  alchemyRpcUrl,
  clearAlchemyDisabledChains,
  markAlchemyChainDisabled,
  solanaRpcUrls,
} from "../lib/indexer/shared/rpc-endpoints.mjs";
import { executionRpcUrlsFor } from "../workers/execution-config.mjs";
import { watchRpcUrls } from "../workers/chain-config.mjs";

const libDefaults = {
  ethereum: ["https://ethereum.publicnode.com"],
  base: ["https://base.drpc.org", "https://mainnet.base.org"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
  polygon: ["https://polygon-bor-rpc.publicnode.com"],
  unichain: ["https://mainnet.unichain.org"],
  linea: ["https://rpc.linea.build"],
  optimism: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"],
  bsc: ["https://bsc-dataseed.binance.org", "https://bsc-rpc.publicnode.com"],
  avalanche: ["https://api.avax.network/ext/bc/C/rpc", "https://avalanche-c-chain-rpc.publicnode.com"],
  scroll: ["https://rpc.scroll.io", "https://scroll-rpc.publicnode.com"],
};

const workerDefaults = {
  ethereum: ["https://ethereum.publicnode.com"],
  base: ["https://base-rpc.publicnode.com", "https://base.drpc.org", "https://mainnet.base.org"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com", "https://arbitrum.publicnode.com"],
  polygon: ["https://polygon-bor-rpc.publicnode.com"],
  unichain: ["https://mainnet.unichain.org", "https://unichain.drpc.org"],
  linea: ["https://rpc.linea.build", "https://linea.drpc.org"],
  optimism: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"],
  bsc: ["https://bsc-dataseed.binance.org", "https://bsc-rpc.publicnode.com"],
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
      assert.deepEqual(rpc.rpcUrlsFor(chain, { [key]: ankr }), urls);
      for (const host of ["1rpc.io", "llamarpc.com", "publicnode.com", "blastapi.io", "meowrpc.com"]) {
        const last = `https://example.${host}`;
        if (host === "llamarpc.com") {
          assert.deepEqual(rpc.rpcUrlsFor(chain, { [key]: last }), urls);
        } else {
          assert.deepEqual(rpc.rpcUrlsFor(chain, { [key]: last }), [...urls, last]);
        }
      }
    }
    assert.deepEqual(rpc.rpcUrlsFor("base", { RPC_URL_BASE: "https://mainnet.base.org" }),
      ["https://mainnet.base.org", ...defaults.base.filter((url) => url !== "https://mainnet.base.org")]);
    assert.deepEqual(rpc.rpcUrlsFor("scroll", { RPC_URL_SCROLL: defaults.scroll[1] }), defaults.scroll);
  });

  test(`${name} prefers Alchemy when ALCHEMY_API_KEY is present`, () => {
    const alchemyKey = "test-alchemy-key";
    for (const chain of Object.keys(defaults)) {
      const urls = rpc.rpcUrlsFor(chain, {
        ALCHEMY_API_KEY: alchemyKey,
        [`RPC_URL_${chain.toUpperCase()}`]: "https://ethereum.publicnode.com",
      });
      assert.equal(urls[0], alchemyRpcUrl(chain, { ALCHEMY_API_KEY: alchemyKey }));
      assert.ok(urls.includes(defaults[chain][0]));
      assert.equal(urls.some((url) => url.includes("polygon-rpc.com") || url.includes("llamarpc.com") || url.includes("rpc.ankr.com")), false);
    }
    assert.equal(
      alchemyRpcUrl("unichain", { ALCHEMY_API_KEY: alchemyKey }),
      "https://unichain-mainnet.g.alchemy.com/v2/test-alchemy-key",
    );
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

test("Solana RPC order is Helius, then Chainstack, then public", () => {
  assert.deepEqual(solanaRpcUrls({}), ["https://api.mainnet-beta.solana.com"]);
  assert.deepEqual(
    solanaRpcUrls({ RPC_URL_SOLANA: "https://solana-mainnet.core.chainstack.com/example" }),
    ["https://solana-mainnet.core.chainstack.com/example", "https://api.mainnet-beta.solana.com"],
  );
  assert.deepEqual(
    solanaRpcUrls({
      HELIUS_API_KEY: "helius-test",
      RPC_URL_SOLANA: "https://solana-mainnet.core.chainstack.com/example",
    }),
    [
      "https://mainnet.helius-rpc.com/?api-key=helius-test",
      "https://solana-mainnet.core.chainstack.com/example",
      "https://api.mainnet-beta.solana.com",
    ],
  );
});

test("execution and keeper watch RPCs prefer Alchemy when the key is present", () => {
  const env = {
    ALCHEMY_API_KEY: "test-alchemy-key",
    RPC_URL_EXECUTION: "https://mainnet.base.org",
    RPC_URL_ARBITRUM_EXECUTION: "https://arb1.arbitrum.io/rpc",
    RPC_URL_OPTIMISM_EXECUTION: "https://mainnet.optimism.io",
    RPC_URL_ETHEREUM: "https://ethereum.publicnode.com",
  };
  assert.deepEqual(executionRpcUrlsFor("base", env), [
    "https://base-mainnet.g.alchemy.com/v2/test-alchemy-key",
    "https://mainnet.base.org",
  ]);
  assert.equal(executionRpcUrlsFor("arbitrum", env)[0], "https://arb-mainnet.g.alchemy.com/v2/test-alchemy-key");
  assert.equal(executionRpcUrlsFor("optimism", env)[0], "https://opt-mainnet.g.alchemy.com/v2/test-alchemy-key");
  assert.equal(watchRpcUrls("ethereum", env)[0], "https://eth-mainnet.g.alchemy.com/v2/test-alchemy-key");
  assert.equal(watchRpcUrls("base", env)[0], "https://base-mainnet.g.alchemy.com/v2/test-alchemy-key");
});

for (const [chain, size, libDelay, workerDelay] of [["base", 200n, 60, 150], ["bsc", 200n, 30, 60]]) {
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
    assert.deepEqual(await logs.fetchLogsChunked({ getLogs }, {}, 1n, 2000n, "base"), []);
    assert.equal(getLogs.mock.callCount(), 6);
    assert.equal(warn.mock.callCount(), logs === workerLogs ? 6 : 0);
  }
});

test("PAYG Alchemy getLogs chunks stay at or under the verified 200-block range", () => {
  for (const [chain, size] of Object.entries(libLogs.LOG_CHUNK_SIZE)) {
    if (size === 0n) continue;
    assert.ok(size <= 200n, `${chain} chunk ${size}`);
    assert.equal(size, 200n, `${chain} chunk ${size}`);
  }
});

test("missing keyed bindings fall back to public RPCs", () => {
  assert.equal(libRpc.rpcUrlsFor("base")[0], "https://base.drpc.org");
  assert.equal(workerRpc.rpcUrlsFor("ethereum")[0], "https://ethereum.publicnode.com");
  assert.deepEqual(solanaRpcUrls({}), ["https://api.mainnet-beta.solana.com"]);
  assert.equal(executionRpcUrlsFor("base", { RPC_URL_EXECUTION: "https://mainnet.base.org" })[0], "https://mainnet.base.org");
});

test("optional Alchemy networks fall back to public defaults after a 403", () => {
  clearAlchemyDisabledChains();
  const env = { ALCHEMY_API_KEY: "test-alchemy-key" };
  assert.equal(workerRpc.rpcUrlsFor("unichain", env)[0], "https://unichain-mainnet.g.alchemy.com/v2/test-alchemy-key");
  markAlchemyChainDisabled("unichain");
  markAlchemyChainDisabled("linea");
  markAlchemyChainDisabled("avalanche");
  markAlchemyChainDisabled("scroll");
  assert.equal(workerRpc.rpcUrlsFor("unichain", env)[0], "https://mainnet.unichain.org");
  assert.equal(workerRpc.rpcUrlsFor("linea", env)[0], "https://rpc.linea.build");
  assert.equal(workerRpc.rpcUrlsFor("avalanche", env)[0], "https://api.avax.network/ext/bc/C/rpc");
  assert.equal(workerRpc.rpcUrlsFor("scroll", env)[0], "https://rpc.scroll.io");
  assert.equal(workerRpc.rpcUrlsFor("base", env)[0], "https://base-mainnet.g.alchemy.com/v2/test-alchemy-key");
  clearAlchemyDisabledChains();
});

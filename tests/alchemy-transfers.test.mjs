import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(name, context, next) {
    if (name.startsWith("@/")) {
      return next(new URL("../" + name.slice(2) + (name.endsWith(".mjs") ? "" : ".ts"), import.meta.url).href, context);
    }
    if (name.startsWith(".") && context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href)
        && !/\.[mt]js$|\.ts$/.test(name)) {
      return next(name + ".ts", context);
    }
    return next(name, context);
  },
});
import {
  ALCHEMY_GET_ASSET_TRANSFERS_CU,
  ALCHEMY_TRANSFERS_CHAINS,
  ALCHEMY_TRANSFERS_UNSUPPORTED_CHAINS,
  alchemyPaginateAssetTransfers,
  alchemyTransfersBaseUrl,
  alchemyTransfersSupported,
  mergeAlchemyTransfers,
} from "../lib/indexer/shared/alchemy-transfers.mjs";
import { alchemyGetTokenTransfers } from "../workers/indexer/alchemy-tokentx.mjs";
import { getWalletTokenTransfers } from "../workers/indexer/transfer-fetch.mjs";
import { ALCHEMY_PRIMARY_CHAINS } from "../workers/indexer/routers.mjs";

const {
  getWalletTransferHistory,
  resetWalletTransferHistoryCache,
} = await import("../lib/indexer/wallet-transfer-history.ts");

const address = "0x1111111111111111111111111111111111111111";
const other = "0x2222222222222222222222222222222222222222";

function transfer(overrides = {}) {
  return {
    hash: overrides.hash ?? "0xabc",
    uniqueId: overrides.uniqueId ?? `${overrides.hash ?? "0xabc"}:erc20`,
    from: overrides.from ?? other,
    to: overrides.to ?? address,
    asset: overrides.asset ?? "USDC",
    category: "erc20",
    blockNum: overrides.blockNum ?? "0x10",
    rawContract: { value: "0x0de0b6b3a7640000", address: "0xtoken", decimal: "0x12" },
    metadata: { blockTimestamp: overrides.ts ?? "2026-12-01T00:00:00.000Z" },
    ...overrides,
  };
}

test("Transfers API covers the enabled EVM chains and excludes Solana, TRON, and XRPL", () => {
  assert.deepEqual(ALCHEMY_PRIMARY_CHAINS, ALCHEMY_TRANSFERS_CHAINS);
  for (const chain of ["ethereum", "optimism", "base", "arbitrum", "polygon", "bsc", "unichain", "linea", "avalanche", "scroll"]) {
    assert.equal(alchemyTransfersSupported(chain), true, chain);
  }
  for (const chain of ALCHEMY_TRANSFERS_UNSUPPORTED_CHAINS) {
    assert.equal(alchemyTransfersSupported(chain), false, chain);
    assert.equal(alchemyTransfersBaseUrl(chain, { ALCHEMY_API_KEY: "test-key" }), null);
  }
  assert.equal(ALCHEMY_GET_ASSET_TRANSFERS_CU, 120);
  assert.equal(
    alchemyTransfersBaseUrl("ethereum", { ALCHEMY_API_KEY: "test-key" }),
    "https://eth-mainnet.g.alchemy.com/v2/test-key",
  );
});

test("pagination follows pageKey until the last page or the row limit", async () => {
  const calls = [];
  const fetchImpl = async (_url, options) => {
    const params = JSON.parse(options.body).params[0];
    calls.push(params);
    if (!params.pageKey) {
      return Response.json({
        result: {
          transfers: [transfer({ hash: "0x1", uniqueId: "1" }), transfer({ hash: "0x2", uniqueId: "2" })],
          pageKey: "page-2",
        },
      });
    }
    assert.equal(params.pageKey, "page-2");
    return Response.json({
      result: {
        transfers: [transfer({ hash: "0x3", uniqueId: "3" })],
      },
    });
  };

  const result = await alchemyPaginateAssetTransfers(
    "https://eth-mainnet.g.alchemy.com/v2/test-key",
    { fromAddress: address, category: ["erc20"], order: "desc", withMetadata: true },
    { limit: 10, maxPages: 3, pageSize: 2, fetchImpl },
  );
  assert.equal(result.pages, 2);
  assert.equal(result.pageKey, null);
  assert.deepEqual(result.transfers.map((row) => row.hash), ["0x1", "0x2", "0x3"]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].maxCount, "0x2");
  assert.equal(calls[0].withMetadata, true);
});

test("pagination stops at maxPages even when a pageKey remains", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return Response.json({
      result: {
        transfers: [transfer({ hash: `0x${calls}`, uniqueId: String(calls) })],
        pageKey: `page-${calls + 1}`,
      },
    });
  };
  const result = await alchemyPaginateAssetTransfers(
    "https://base-mainnet.g.alchemy.com/v2/test-key",
    { toAddress: address, category: ["erc20"] },
    { limit: 10, maxPages: 2, pageSize: 1, fetchImpl },
  );
  assert.equal(calls, 2);
  assert.equal(result.pages, 2);
  assert.equal(result.pageKey, "page-3");
  assert.equal(result.transfers.length, 2);
});

test("merged Alchemy rows keep metadata timestamps and newest-first order", () => {
  const rows = mergeAlchemyTransfers([
    transfer({ hash: "0xold", uniqueId: "old", ts: "2026-11-01T00:00:00.000Z", blockNum: "0x1" }),
    transfer({ hash: "0xnew", uniqueId: "new", ts: "2026-12-20T00:00:00.000Z", blockNum: "0x2" }),
  ], "ethereum", 10);
  assert.equal(rows[0].hash, "0xnew");
  assert.equal(rows[0].timeStamp, Math.floor(Date.parse("2026-12-20T00:00:00.000Z") / 1000));
});

test("indexer token history paginates inbound and outbound Alchemy pages", async (t) => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const params = JSON.parse(options.body).params[0];
    seen.push(params);
    const direction = params.fromAddress ? "out" : "in";
    if (!params.pageKey) {
      return Response.json({
        result: {
          transfers: [transfer({
            hash: `${direction}-1`,
            uniqueId: `${direction}-1`,
            from: direction === "out" ? address : other,
            to: direction === "out" ? other : address,
          })],
          pageKey: `${direction}-page-2`,
        },
      });
    }
    return Response.json({
      result: {
        transfers: [transfer({
          hash: `${direction}-2`,
          uniqueId: `${direction}-2`,
          from: direction === "out" ? address : other,
          to: direction === "out" ? other : address,
          ts: "2026-12-21T00:00:00.000Z",
        })],
      },
    });
  });

  const rows = await alchemyGetTokenTransfers("ethereum", address, 10, {
    ALCHEMY_API_KEY: "test-key",
    alchemyTransferMaxPages: 2,
  });
  assert.equal(seen.length, 4);
  assert.ok(seen.every((params) => params.withMetadata === true));
  assert.equal(rows.length, 4);
  assert.equal(rows[0].hash, "out-2");
});

test("wallet transfer fetch falls back to Etherscan when Alchemy fails", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (options?.method === "POST") {
      return Response.json({ error: { message: "Temporary unavailable" } }, { status: 500 });
    }
    const parsed = new URL(url);
    assert.equal(parsed.searchParams.get("action"), "tokentx");
    return Response.json({
      status: "1",
      result: [{
        hash: "0xetherscan",
        from: other,
        to: address,
        value: "1",
        tokenSymbol: "USDC",
        tokenDecimal: "6",
        contractAddress: "0xtoken",
        timeStamp: "1700000000",
        blockNumber: "12",
      }],
    });
  });

  const result = await getWalletTokenTransfers(
    { ALCHEMY_API_KEY: "test-key", ETHERSCAN_API_KEY: "etherscan-key" },
    "ethereum",
    address,
    { transferLimit: 10, maxTokenTxPages: 1 },
  );
  assert.equal(result.source, "etherscan");
  assert.equal(result.rows[0].hash, "0xetherscan");
});

test("wallet transfer fetch uses Alchemy on supported chains and does not call it for Solana", async (t) => {
  const hosts = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    hosts.push(String(url));
    if (options?.method === "POST") {
      return Response.json({ result: { transfers: [transfer()] } });
    }
    throw new Error(`unexpected fetch ${url}`);
  });

  const alchemy = await getWalletTokenTransfers(
    { ALCHEMY_API_KEY: "test-key" },
    "base",
    address,
    { transferLimit: 5 },
  );
  assert.equal(alchemy.source, "alchemy");
  assert.equal(alchemy.rows.length, 1);
  assert.ok(hosts.every((url) => url.includes("base-mainnet.g.alchemy.com")));

  const solana = await getWalletTokenTransfers(
    { ALCHEMY_API_KEY: "test-key" },
    "solana",
    address,
    { transferLimit: 5 },
  );
  assert.notEqual(solana.source, "alchemy");
  assert.equal(hosts.some((url) => url.includes("solana-mainnet.g.alchemy.com")), false);
});

test("website history uses server-side Alchemy and caches the result", async (t) => {
  resetWalletTransferHistoryCache();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls += 1;
    assert.match(String(url), /eth-mainnet\.g\.alchemy\.com\/v2\/test-key/);
    const params = JSON.parse(options.body).params[0];
    assert.equal(params.withMetadata, true);
    assert.deepEqual(params.category, ["external", "erc20", "internal"]);
    return Response.json({
      result: {
        transfers: [transfer({
          from: params.fromAddress ? address : other,
          to: params.toAddress ? address : other,
        })],
      },
    });
  });

  const previous = process.env.ALCHEMY_API_KEY;
  process.env.ALCHEMY_API_KEY = "test-key";
  try {
    const first = await getWalletTransferHistory(address, ["ethereum"]);
    const second = await getWalletTransferHistory(address, ["ethereum"]);
    assert.equal(first?.source, "alchemy");
    assert.equal(first?.transfers[0].tokenSymbol, "USDC");
    assert.equal(first?.transfers[0].explorerUrl, "https://etherscan.io/tx/0xabc");
    assert.equal(second?.fetchedAt, first?.fetchedAt);
    assert.equal(calls, 2);
    assert.equal(await getWalletTransferHistory("So11111111111111111111111111111111111111112", ["solana"]), null);
  } finally {
    if (previous === undefined) delete process.env.ALCHEMY_API_KEY;
    else process.env.ALCHEMY_API_KEY = previous;
    resetWalletTransferHistoryCache();
  }
});

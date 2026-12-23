import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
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

const { DISCOVERY_ROUTERS, RETIRED_NO_CODE_ROUTERS } = await import("../workers/indexer/routers.mjs");
const { mapPortfolioTokens } = await import("../lib/indexer/alchemy-portfolio.ts");
const { verifyAlchemySignature, webhookEventIds } = await import("../lib/alchemy-webhook.ts");
const { heliusTxsToTransfers } = await import("../workers/indexer/solana-discover.mjs");
const { unscoredWallet } = await import("../lib/indexer/live-wallet-score.ts");

test("discovery routers no longer include verified no-code addresses", () => {
  const all = Object.values(DISCOVERY_ROUTERS).flat().map((a) => a.toLowerCase());
  assert.equal(all.includes(RETIRED_NO_CODE_ROUTERS.wrongSwapRouter02.toLowerCase()), false);
  assert.equal(all.includes(RETIRED_NO_CODE_ROUTERS.polygonUnknown.toLowerCase()), false);
  assert.equal(all.includes(RETIRED_NO_CODE_ROUTERS.avalancheUnknown1.toLowerCase()), false);
  assert.equal(all.includes(RETIRED_NO_CODE_ROUTERS.avalancheUnknown2.toLowerCase()), false);
  assert.equal(DISCOVERY_ROUTERS.unichain.map((a) => a.toLowerCase()).includes(RETIRED_NO_CODE_ROUTERS.universalRouter.toLowerCase()), false);
  assert.equal(DISCOVERY_ROUTERS.linea.map((a) => a.toLowerCase()).includes(RETIRED_NO_CODE_ROUTERS.universalRouter.toLowerCase()), false);
  assert.equal(DISCOVERY_ROUTERS.scroll.map((a) => a.toLowerCase()).includes(RETIRED_NO_CODE_ROUTERS.universalRouter.toLowerCase()), false);
  for (const chain of ["ethereum", "arbitrum", "polygon", "linea", "optimism"]) {
    assert.ok(
      DISCOVERY_ROUTERS[chain].some((a) => a.toLowerCase() === "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45"),
      chain,
    );
  }
});

test("portfolio mapper converts hex balances and USD prices", () => {
  const rows = mapPortfolioTokens([
    {
      network: "eth-mainnet",
      tokenAddress: null,
      tokenBalance: "0xde0b6b3a7640000",
      tokenMetadata: { symbol: null, decimals: null, name: null },
      tokenPrices: [{ currency: "usd", value: "2000" }],
    },
    {
      network: "base-mainnet",
      tokenAddress: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      tokenBalance: "0x0f4240",
      tokenMetadata: { symbol: "USDC", decimals: 6, name: "USD Coin" },
      tokenPrices: [{ currency: "usd", value: "1" }],
    },
  ]);
  assert.equal(rows[0].symbol, "ETH");
  assert.equal(rows[0].quantity, 1);
  assert.equal(rows[0].valueUsd, 2000);
  assert.equal(rows[1].symbol, "USDC");
  assert.equal(rows[1].quantity, 1);
});

test("webhook signatures must match the raw body and event ids dedupe", () => {
  const body = '{"id":"evt-1","event":{"activity":[{"hash":"0xabc","logIndex":2}]}}';
  const key = "whsec_test";
  const sig = createHmac("sha256", key).update(body, "utf8").digest("hex");
  assert.equal(verifyAlchemySignature(body, sig, key), true);
  assert.equal(verifyAlchemySignature(body, "00", key), false);
  assert.equal(verifyAlchemySignature(body + " ", sig, key), false);
  assert.deepEqual(webhookEventIds(JSON.parse(body)), ["event:evt-1", "tx:0xabc:2"]);
});

test("Helius activity maps to scored transfer rows without inventing prices", () => {
  const rows = heliusTxsToTransfers("Wallet111", [{
    signature: "sig1",
    timestamp: 1_700_000_000,
    tokenTransfers: [{ fromUserAccount: "A", toUserAccount: "Wallet111", tokenAmount: 2, mint: "Mint1" }],
    nativeTransfers: [{ fromUserAccount: "Wallet111", toUserAccount: "B", amount: 1_000_000_000 }],
  }]);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].tokenSymbol, "SOL");
  const wallet = unscoredWallet("0x1111111111111111111111111111111111111111", ["polygon"], "Discovered");
  assert.equal(wallet.scores["90d"].roi, 0);
  assert.equal(wallet.scores["90d"].tradeCount, 0);
});

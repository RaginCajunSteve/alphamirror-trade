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

const { DISCOVERY_ROUTERS, RETIRED_NO_CODE_ROUTERS, RETIRED_DUMMY_ROUTERS } = await import("../workers/indexer/routers.mjs");
const { mapPortfolioTokens } = await import("../lib/indexer/alchemy-portfolio.ts");
const { verifyAlchemySignature, webhookEventIds, alchemyWebhookSigningKeys, alchemyWebhookChain } = await import("../lib/alchemy-webhook.ts");
const { heliusTxsToTransfers, discoverSolanaWallets } = await import("../workers/indexer/solana-discover.mjs");
const { transferUsdEstimate } = await import("../workers/indexer/score-wallet.mjs");
const { discoverFromRoutersAlchemy } = await import("../workers/indexer/alchemy-discover.mjs");
const { clearRouterCodeCache } = await import("../workers/indexer/router-code.mjs");
const { routerBytecodeLooksReal } = await import("../workers/indexer/router-code.mjs");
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
  for (const chain of ["ethereum", "arbitrum", "polygon", "optimism"]) {
    assert.ok(
      DISCOVERY_ROUTERS[chain].some((a) => a.toLowerCase() === "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45"),
      chain,
    );
  }
  for (const chain of ["unichain", "linea", "scroll"]) {
    const routers = DISCOVERY_ROUTERS[chain].map((a) => a.toLowerCase());
    assert.equal(routers.includes(RETIRED_DUMMY_ROUTERS.swapRouter02.toLowerCase()), false, chain);
    assert.equal(routers.includes(RETIRED_DUMMY_ROUTERS.uniswapV3SwapRouter.toLowerCase()), false, chain);
    assert.equal(routers.includes(RETIRED_DUMMY_ROUTERS.staleUnichainLineaUniversalRouter.toLowerCase()), false, chain);
    assert.equal(routers.includes(RETIRED_DUMMY_ROUTERS.staleScrollSyncSwapV2.toLowerCase()), false, chain);
  }
  assert.ok(DISCOVERY_ROUTERS.unichain.map((a) => a.toLowerCase()).includes("0xd1b797d92d87b688193a2b976efc8d577d204343"));
  assert.ok(DISCOVERY_ROUTERS.linea.map((a) => a.toLowerCase()).includes("0xdc264714f68d84cf29bc605589405e78bdbe7c9f"));
  assert.ok(DISCOVERY_ROUTERS.scroll.map((a) => a.toLowerCase()).includes("0x88a0e09d40b021c0590cf106b7f87a909b9c508c"));
});

test("dummy router bytecode is rejected even when code is present", () => {
  const dummy = "0x" + Buffer.from("xxxxUSDT transfer failed").toString("hex").padEnd(2109 * 2, "0");
  const real = "0x" + "60".repeat(5000);
  assert.equal(routerBytecodeLooksReal(dummy), false);
  assert.equal(routerBytecodeLooksReal(real), true);
  assert.equal(routerBytecodeLooksReal("0x60016000"), false);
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

test("webhook signing keys resolve per network and map Alchemy networks to chains", () => {
  const keys = alchemyWebhookSigningKeys({
    ALCHEMY_WEBHOOK_SIGNING_KEY: "fallback",
    ALCHEMY_WEBHOOK_SIGNING_KEY_BASE_MAINNET: "base-key",
    ALCHEMY_WEBHOOK_SIGNING_KEYS: JSON.stringify({ ETH_MAINNET: "eth-key", "wh_123": "id-key" }),
  }, "BASE_MAINNET", "wh_123");
  assert.equal(keys[0], "id-key");
  assert.ok(keys.includes("base-key"));
  assert.ok(keys.includes("fallback"));
  assert.equal(alchemyWebhookChain("ETH_MAINNET"), "ethereum");
  assert.equal(alchemyWebhookChain("SCROLL_MAINNET"), "scroll");
  assert.equal(alchemyWebhookChain("UNICHAIN_MAINNET"), "unichain");
});

test("Helius activity maps to scored transfer rows without inventing prices", () => {
  const rows = heliusTxsToTransfers("Wallet111", [{
    signature: "sig1",
    timestamp: 1_700_000_000,
    tokenTransfers: [{
      fromUserAccount: "A",
      toUserAccount: "Wallet111",
      tokenAmount: 2,
      mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    }],
    nativeTransfers: [{ fromUserAccount: "Wallet111", toUserAccount: "B", amount: 1_000_000_000 }],
  }]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].tokenSymbol, "USDC");
  assert.equal(rows[0].tokenDecimal, 6);
  assert.equal(rows[0].contractAddress, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.equal(rows[0].value, "2000000");
  assert.equal(rows[1].tokenSymbol, "SOL");
  assert.equal(rows[1].contractAddress, "So11111111111111111111111111111111111111112");
  assert.equal(transferUsdEstimate(rows[0]), 2);
  assert.equal(transferUsdEstimate(rows[1]), 0);
  assert.equal(transferUsdEstimate({ ...rows[1], priceUsd: 140 }), 140);
  assert.notEqual(transferUsdEstimate({ ...rows[1], priceUsd: 140 }), 3500);
  const wallet = unscoredWallet("0x1111111111111111111111111111111111111111", ["polygon"], "Discovered");
  assert.equal(wallet.scores["90d"].roi, 0);
  assert.equal(wallet.scores["90d"].tradeCount, 0);
});

test("Solana discovery keeps Jupiter fee payers and drops program accounts", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json([
    {
      timestamp: 1_700_000_100,
      feePayer: "Trader111111111111111111111111111111111",
      accountData: [
        { account: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4" },
        { account: "TokenAccount111111111111111111111111111" },
        { account: "Trader111111111111111111111111111111111" },
      ],
    },
  ]));
  const rows = await discoverSolanaWallets({ HELIUS_API_KEY: "test-helius" }, 10);
  assert.deepEqual(rows.map((row) => row.address), ["Trader111111111111111111111111111111111"]);
});

test("known token addresses used for USD estimates are 20-byte hex", () => {
  const lineaUsdc = "0x176211869ca2b568f2a7d4ee941e073a821ee1ff";
  const lineaWeth = "0xe5d7c2a44ffddf6b295a15c148167daaaf5cf34f";
  const cbbtc = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
  for (const address of [lineaUsdc, lineaWeth, cbbtc]) {
    assert.match(address, /^0x[0-9a-f]{40}$/);
  }
  assert.equal(transferUsdEstimate({
    tokenSymbol: "",
    contractAddress: lineaUsdc,
    tokenDecimal: 6,
    value: "2500000",
  }), 2.5);
  assert.equal(transferUsdEstimate({
    tokenSymbol: "",
    contractAddress: lineaWeth,
    tokenDecimal: 18,
    value: "1000000000000000000",
  }), 3500);
  assert.equal(transferUsdEstimate({
    tokenSymbol: "",
    contractAddress: cbbtc,
    tokenDecimal: 8,
    value: "100000000",
  }), 100_000);
});

test("Alchemy router discovery uses transfer counterparties and skips per-transfer sender lookups", async (t) => {
  clearRouterCodeCache();
  const methods = [];
  const trader = "0x3333333333333333333333333333333333333333";
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const body = JSON.parse(options.body);
    methods.push(body.method);
    if (body.method === "eth_getCode") return Response.json({ result: "0x" + "60".repeat(5000) });
    if (body.method === "eth_blockNumber") return Response.json({ result: "0x100000" });
    if (body.method === "eth_getTransactionByHash") {
      throw new Error("per-transfer sender lookup should not run");
    }
    const params = body.params?.[0] ?? {};
    const recent = {
      hash: "0xabc",
      from: trader,
      to: params.toAddress ?? "0x4444444444444444444444444444444444444444",
      metadata: { blockTimestamp: new Date().toISOString() },
    };
    return Response.json({ result: { transfers: [recent] } });
  });

  const rows = await discoverFromRoutersAlchemy({ ALCHEMY_API_KEY: "test-key" }, "ethereum", 2);
  assert.equal(methods.includes("eth_getTransactionByHash"), false);
  assert.ok(rows.some((row) => row.address === trader));
});

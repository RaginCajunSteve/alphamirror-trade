import assert from "node:assert/strict";
import test from "node:test";

const lb = await import("../lib/indexer/binance-bsc-leaderboard.ts");
const hold = await import("../lib/indexer/binance-wallet-holdings.ts");

const row = (over = {}) => ({
  address: "0x104572153bce73220b26429b1f3fb99907897d60",
  realizedPnl: "80469.46",
  realizedPnlPercent: "1.6218",
  winRate: "1",
  totalVolume: "207235.67",
  totalTxCnt: 54,
  dailyPNL: [
    { realizedPnl: "100", dt: "2026-12-20" },
    { realizedPnl: "-50", dt: "2026-12-21" },
    { realizedPnl: "20", dt: "2026-12-22" },
  ],
  ...over,
});

test("maps Binance BSC leaderboard rows with real stats and bounded drawdown", () => {
  const w = lb.mapBinanceRow(row(), "30d", "30d");
  assert.ok(w);
  assert.equal(w.address, "0x104572153bce73220b26429b1f3fb99907897d60");
  assert.deepEqual(w.chainsActive, ["bsc"]);
  assert.equal(w.scores["30d"].roi, 1.6218);
  assert.equal(w.scores["30d"].tradeCount, 54);
  assert.equal(w.scores["30d"].maxDrawdown, 0.5);
  assert.equal(w.discoverySource, "binance-web3-leaderboard");
  assert.deepEqual(w.equityCurve["90d"], []);
  assert.ok(Array.isArray(w.enrichment.swapErrors));
});

test("drops invalid, losing, or low-trade rows", () => {
  assert.equal(lb.mapBinanceRow(row({ address: "nope" }), "30d", "30d"), null);
  assert.equal(lb.mapBinanceRow(row({ realizedPnlPercent: "-0.2" }), "30d", "30d"), null);
  assert.equal(lb.mapBinanceRow(row({ totalTxCnt: 2 }), "30d", "30d"), null);
});

test("merge adds only new BSC wallets and survives upstream failure", async () => {
  lb.resetBinanceBscMemoryCache();
  const base = {
    window: "30d",
    source: "indexer-live",
    pipeline: ["x"],
    enrichedAt: "now",
    scoredAt: null,
    wallets: [{ address: "0x104572153BCE73220b26429b1f3fb99907897d60" }],
  };
  const okFetch = async () =>
    new Response(JSON.stringify({ code: "000000", data: { data: [row(), row({ address: "0xabc0000000000000000000000000000000000001" })] } }), { status: 200 });
  const merged = await lb.withBinanceBscWallets(base, { fetchImpl: okFetch });
  assert.equal(merged.binanceBsc.added, 1);
  assert.equal(merged.wallets.length, 2);
  assert.equal((await lb.findBinanceBscWallet("0xabc0000000000000000000000000000000000001")).address, "0xabc0000000000000000000000000000000000001");

  lb.resetBinanceBscMemoryCache();
  const failFetch = async () => new Response("blocked", { status: 451 });
  const same = await lb.withBinanceBscWallets(base, { fetchImpl: failFetch });
  assert.equal(same.wallets.length, 1);
});

test("holdings: chain selection, mapping, and graceful failure", async () => {
  assert.equal(hold.pickBinanceChain("0x104572153bce73220b26429b1f3fb99907897d60", ["bsc"]), "bsc");
  assert.equal(hold.pickBinanceChain("0x104572153bce73220b26429b1f3fb99907897d60", ["arbitrum"]), null);
  const mapped = hold.mapHoldings([
    { symbol: "A", remainQty: "2", price: "3", percentChange24h: "1.5" },
    { symbol: "B", remainQty: "0", price: "9" },
    { symbol: "C", remainQty: "1", price: "10" },
  ]);
  assert.deepEqual(mapped.map((h) => h.symbol), ["C", "A"]);
  assert.equal(mapped[1].valueUsd, 6);

  const okFetch = async () =>
    new Response(JSON.stringify({ code: "000000", data: { list: [{ symbol: "A", remainQty: "2", price: "3" }] } }), { status: 200 });
  const res = await hold.getBinanceHoldings("0x204572153bce73220b26429b1f3fb99907897d60", ["bsc"], { fetchImpl: okFetch });
  assert.equal(res.holdings.length, 1);
  assert.equal(res.totalValueUsd, 6);
  const bad = await hold.getBinanceHoldings("0x304572153bce73220b26429b1f3fb99907897d60", ["bsc"], {
    fetchImpl: async () => new Response("no", { status: 403 }),
  });
  assert.equal(bad, null);
});

test("binance-leaderboard 6-dimension score follows the skill's tables", () => {
  const s = lb.scoreBinanceLeaderboardRow({
    winRate: "0.75",
    realizedPnl: "120000",
    avgBuyVolume: "10000",
    tags: ["KOL"],
    genericAddressTagList: [{ tagName: "Smart Money" }],
    dailyPNL: [{ realizedPnl: "10" }, { realizedPnl: "10" }, { realizedPnl: "10" }, { realizedPnl: "-1" }],
    tokenDistribution: { gt500Cnt: 2, between0And500Cnt: 8, between0AndNegative50Cnt: 0, ltNegative50Cnt: 0 },
  });
  assert.equal(s.dimensions.winRate, 25);
  assert.equal(s.dimensions.pnl, 10);
  assert.equal(s.dimensions.followFriendly, 10);
  assert.equal(s.dimensions.tags, 15);
  assert.equal(s.dimensions.drawdown, 20);
  assert.equal(s.dimensions.stability, 15);
  assert.equal(s.total, 95);
  assert.equal(s.rating, "excellent");
  const poor = lb.scoreBinanceLeaderboardRow({ winRate: "0.2", realizedPnl: "-5", avgBuyVolume: "10" });
  assert.equal(poor.rating, "poor");
});

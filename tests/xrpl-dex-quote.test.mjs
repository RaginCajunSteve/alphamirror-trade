import assert from "node:assert/strict";
import test from "node:test";

const m = await import("../lib/xrpl-dex-quote.ts");
const RLUSD = "524C555344000000000000000000000000000000";
const ISS = "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De";

test("drops strings convert to XRP and IOU values pass through", () => {
  assert.equal(m.xrplAmountToNumber("25000000"), 25);
  assert.equal(m.xrplAmountToNumber({ currency: "USD", issuer: ISS, value: "3.5" }), 3.5);
  assert.equal(m.xrpToDropsString(0.1 + 0.2), "300000");
});

test("quote skips unfunded phantom offers and uses funded depth", () => {
  const q = m.quoteFromBookOffers([
    { TakerGets: "10000000", TakerPays: { currency: RLUSD, issuer: ISS, value: "100" }, taker_gets_funded: "0" },
    { TakerGets: "20000000", TakerPays: { currency: RLUSD, issuer: ISS, value: "15" }, taker_gets_funded: "5000000" },
    { TakerGets: "10000000", TakerPays: { currency: RLUSD, issuer: ISS, value: "7" } },
  ]);
  assert.ok(q);
  assert.equal(q.unfundedOffers, 1);
  assert.equal(q.liveOffers, 2);
  assert.equal(q.rate, 20 / 15);
  assert.equal(q.fundedDepthIn, 5 + 10);
});

test("quote returns null when every offer is unfunded", () => {
  assert.equal(m.quoteFromBookOffers([{ TakerGets: "10000000", TakerPays: "5000000", taker_gets_funded: "0" }]), null);
});

const base = {
  currencyLabel: "RLUSD", currency: RLUSD, issuer: ISS,
  ownerCount: 0, reserveBaseXrp: 1, reserveIncXrp: 0.2, feeDrops: 12,
};

test("selling XRP fails when the spend would eat into the reserve", () => {
  const r = m.preflightXrplOffer({ ...base, side: "sell_xrp", amountIn: 25, xrpBalanceDrops: 25_500_000, lines: [{ currency: RLUSD, account: ISS, balance: "0" }] });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(" "), /reserve/);
});

test("selling XRP accounts for the trust line auto-created when buying a token", () => {
  const withLine = m.preflightXrplOffer({ ...base, side: "sell_xrp", amountIn: 1, xrpBalanceDrops: 2_100_000, lines: [{ currency: "RLUSD", account: ISS, balance: "0" }] });
  assert.equal(withLine.ok, true);
  const noLine = m.preflightXrplOffer({ ...base, side: "sell_xrp", amountIn: 1, xrpBalanceDrops: 2_100_000, lines: [] });
  assert.equal(noLine.ok, false);
});

test("selling an issued token requires holding it", () => {
  const r = m.preflightXrplOffer({ ...base, side: "buy_xrp", amountIn: 10, xrpBalanceDrops: 5_000_000, lines: [] });
  assert.equal(r.ok, false);
  assert.match(r.problems.join(" "), /holds 0 RLUSD/);
  const ok = m.preflightXrplOffer({ ...base, side: "buy_xrp", amountIn: 10, xrpBalanceDrops: 5_000_000, lines: [{ currency: RLUSD, account: ISS, balance: "12" }] });
  assert.equal(ok.ok, true);
});

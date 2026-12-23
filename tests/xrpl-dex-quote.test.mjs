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

const RL = { currency: RLUSD, issuer: ISS };

test("depth walk fills requested size across funded offers at each offer's price", () => {
  // Selling XRP for RLUSD: TakerGets = RLUSD (out), TakerPays = XRP drops (in).
  const offers = [
    { TakerGets: { ...RL, value: "20" }, TakerPays: "10000000" }, // 2.0 RLUSD/XRP, 10 XRP capacity
    { TakerGets: { ...RL, value: "19" }, TakerPays: "10000000" }, // 1.9 RLUSD/XRP, 10 XRP capacity
  ];
  const w = m.walkFundedBookDepth(offers, 15);
  assert.ok(w);
  assert.equal(w.partial, false);
  assert.ok(Math.abs(w.estimatedOut - (20 + 9.5)) < 1e-9);
  assert.ok(Math.abs(w.effectiveRate - 29.5 / 15) < 1e-9);
  assert.equal(w.offersUsed, 2);
  assert.equal(w.bestRate, 2);
});

test("depth walk uses funded size and flags partial fills", () => {
  const offers = [
    { TakerGets: { ...RL, value: "20" }, TakerPays: "10000000", taker_gets_funded: { ...RL, value: "10" }, taker_pays_funded: "5000000" }, // 5 XRP funded
    { TakerGets: { ...RL, value: "40" }, TakerPays: "10000000", taker_gets_funded: { ...RL, value: "0" } }, // unfunded phantom, skipped
  ];
  const w = m.walkFundedBookDepth(offers, 25);
  assert.ok(w);
  assert.equal(w.unfundedOffers, 1);
  assert.equal(w.liveOffers, 1);
  assert.ok(Math.abs(w.filledIn - 5) < 1e-9);
  assert.ok(Math.abs(w.estimatedOut - 10) < 1e-9);
  assert.equal(w.partial, true);
  assert.equal(m.walkFundedBookDepth([{ TakerGets: "1", TakerPays: "1", taker_gets_funded: "0" }], 1), null);
});

test("mid and mid-relative slippage", () => {
  // Opposite book: taker gets XRP, pays RLUSD; 0.5 XRP per RLUSD => 2.0 RLUSD per XRP.
  const opp = [{ TakerGets: "5000000", TakerPays: { ...RL, value: "10" } }];
  const o = m.oppositeBestRate(opp);
  assert.equal(o, 2);
  const mid = m.midRate(1.98, o);
  assert.ok(Math.abs(mid - 1.99) < 1e-9);
  assert.ok(Math.abs(m.midRelativeSlippage(1.97, mid) - (1.99 - 1.97) / 1.99) < 1e-12);
  assert.equal(m.midRate(1.98, null), null);
});

test("validated result interpretation", () => {
  assert.equal(m.interpretValidatedTx({ validated: false, meta: { TransactionResult: "tesSUCCESS" } }).kind, "pending");
  assert.equal(m.interpretValidatedTx({ validated: true, meta: { TransactionResult: "tesSUCCESS" } }).kind, "success");
  const killed = m.interpretValidatedTx({ validated: true, meta: { TransactionResult: "tecKILLED" } });
  assert.equal(killed.kind, "not_filled");
  assert.match(killed.message, /did NOT fill/);
  assert.match(killed.message, /fee was claimed/);
  assert.equal(m.interpretValidatedTx({ validated: true, meta: { TransactionResult: "tefPAST_SEQ" } }).kind, "not_filled");
});

test("RequireAuth flag and simulate diagnostics", () => {
  assert.equal(m.issuerRequiresAuth(0x00040000), true);
  assert.equal(m.issuerRequiresAuth(0x00800000), false);
  assert.equal(m.describeSimulateResult({ engine_result: "tesSUCCESS" }), null);
  assert.match(m.describeSimulateResult({ engine_result: "tecNO_AUTH" }), /tecNO_AUTH/);
  assert.match(m.describeSimulateResult({ status: "error", error: "invalidParams", error_message: "bad" }), /invalidParams/);
  assert.equal(m.describeSimulateResult({ status: "error", error: "unknownCmd" }), null);
});

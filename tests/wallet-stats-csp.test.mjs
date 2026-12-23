import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  normalizeCurveUnits,
  maxDrawdownFromCurve,
  normalizeScoreStats,
  formatPct,
} from "../lib/scoring.ts";

test("percent-unit equity curve (Polygon/Solana discovery) is converted to ratio units", () => {
  const curve = [0, 12.6, 25.2, 37.8, 50.4, 63].map((v, i) => ({ date: `d${i}`, cumulativePnlPct: v }));
  const fixed = normalizeCurveUnits(curve, 0.63);
  assert.equal(formatPct(fixed[fixed.length - 1].cumulativePnlPct), "63.0%");
});

test("ratio-unit equity curve is left unchanged", () => {
  const curve = [{ date: "a", cumulativePnlPct: 0 }, { date: "b", cumulativePnlPct: 4.276 }];
  assert.deepEqual(normalizeCurveUnits(curve, 4.2761859634131225), curve);
  const small = [{ date: "a", cumulativePnlPct: 0 }, { date: "b", cumulativePnlPct: 0.47 }];
  assert.deepEqual(normalizeCurveUnits(small, 0.468), small);
});

test("drawdown is peak-to-trough of equity index and bounded to 0-100%", () => {
  // Base 0xa9da…: spike to +1791% then fall to +46.8% => stored 17.44 (1744%)
  const curve = [0, 0, 17.91, 0.943, 0.53, 0.468].map((v, i) => ({ date: `d${i}`, cumulativePnlPct: v }));
  const dd = maxDrawdownFromCurve(curve);
  assert.ok(dd <= 1 && dd > 0.9, `dd=${dd}`);
  const wiped = [{ date: "a", cumulativePnlPct: 0 }, { date: "b", cumulativePnlPct: -1.5 }];
  assert.equal(maxDrawdownFromCurve(wiped), 1);
});

test("stored drawdown > 100% is corrected on read", () => {
  const curve = [0, 14.752, 2.588, 4.276].map((v, i) => ({ date: `d${i}`, cumulativePnlPct: v }));
  const s = normalizeScoreStats(
    { roi: 4.276, maxDrawdown: 12.1637, riskAdjRoi: 0.3516, tradeCount: 18 },
    curve,
  );
  assert.ok(s.maxDrawdown <= 1, `dd=${s.maxDrawdown}`);
  assert.ok(s.maxDrawdown > 0.7);
  assert.ok(Math.abs(s.riskAdjRoi - s.roi / s.maxDrawdown) < 1e-9);
});

test("valid stored drawdown is preserved", () => {
  const curve = [0, 0.2, 0.54].map((v, i) => ({ date: `d${i}`, cumulativePnlPct: v }));
  const s = normalizeScoreStats({ roi: 0.54, maxDrawdown: 0.13, riskAdjRoi: 4.15, tradeCount: 10 }, curve);
  assert.equal(s.maxDrawdown, 0.13);
  assert.equal(s.riskAdjRoi, 4.15);
});

test("single-trade risk-adjusted ROI is not inflated by the 1% drawdown floor", () => {
  const curve = [{ date: "a", cumulativePnlPct: 0 }, { date: "b", cumulativePnlPct: 43.444 }];
  const s = normalizeScoreStats({ roi: 43.444, maxDrawdown: 0.01, riskAdjRoi: 4344.4, tradeCount: 1 }, curve);
  assert.equal(s.riskAdjRoi, 43.444);
  assert.ok(s.maxDrawdown <= 1);
});

test("score-wallet computes bounded drawdown", async () => {
  const src = readFileSync(new URL("../workers/indexer/score-wallet.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("peakEquity"), "score-wallet should use equity-index drawdown");
  const { scoreTransfers } = await import("../workers/indexer/score-wallet.mjs");
  assert.equal(typeof scoreTransfers, "function");
});

test("Xaman link points at the live Xaman site", () => {
  const src = readFileSync(new URL("../components/XrplCopyPanel.tsx", import.meta.url), "utf8");
  assert.ok(!src.includes("xaman.app/detect/xapp"));
  assert.ok(src.includes('const xamanDeepLink = "https://xaman.app/"'));
});

test("CSP header is configured with required allowances", () => {
  const src = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8");
  assert.ok(src.includes("Content-Security-Policy"));
  for (const needle of ["https://challenges.cloudflare.com", "https://js.stripe.com", "wss:", "frame-ancestors 'none'"]) {
    assert.ok(src.includes(needle), needle);
  }
});

test("support worker returns WebSocket upgrade responses untouched", () => {
  const src = readFileSync(new URL("../workers/support-agent.ts", import.meta.url), "utf8");
  assert.ok(src.includes("response.status === 101"));
});

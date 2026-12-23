export function riskAdjustedRoi(roi: number, maxDrawdown: number): number {
  return roi / Math.max(maxDrawdown, 0.01);
}

export function formatAddress(address: string): string {
  if (address.length < 10) return address;
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

export function formatPct(value: number, digits = 1): string {
  return `${(value * 100).toFixed(digits)}%`;
}

export function formatUsd(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(value);
}
/**
 * Wallet stat normalization (read path).
 *
 * - Some discovery builders historically stored equity-curve points in percent units
 *   (63 for 63%) while ROI is stored as a ratio (0.63). Detect that (curve end ≈ ROI × 100)
 *   and convert the curve back to ratio units so formatPct() does not multiply by 100 twice.
 * - Max drawdown is a peak-to-trough decline of the equity index (1 + cumulative return),
 *   which is mathematically bounded to 0–100%. Older scores stored the raw difference of
 *   cumulative returns (e.g. 17.44 = 1744%).
 * - Risk-adjusted ROI = ROI / max drawdown. With a single closed trade no drawdown can be
 *   observed, so the 1% floor turned one lucky trade into a four-digit multiple; in that case
 *   the metric is reported as ROI itself (drawdown treated as 100%).
 */
export const MIN_DRAWDOWN = 0.01;

type CurvePoint = { date: string; cumulativePnlPct: number };

export function normalizeCurveUnits<T extends CurvePoint>(points: T[] | undefined, roi: number): T[] {
  if (!Array.isArray(points) || points.length === 0) return points ?? [];
  const last = points[points.length - 1]?.cumulativePnlPct;
  if (
    Number.isFinite(last) &&
    Number.isFinite(roi) &&
    Math.abs(roi) >= 0.005 &&
    Math.abs(last / roi - 100) <= 5
  ) {
    return points.map((p) => ({ ...p, cumulativePnlPct: p.cumulativePnlPct / 100 }));
  }
  return points;
}

/** Peak-to-trough drawdown of the equity index (1 + cumulative return), bounded to [0, 1]. */
export function maxDrawdownFromCurve(points: CurvePoint[] | undefined): number | null {
  if (!Array.isArray(points) || points.length === 0) return null;
  let peak = 1;
  let maxDd = 0;
  for (const p of points) {
    const equity = 1 + Number(p.cumulativePnlPct);
    if (!Number.isFinite(equity)) continue;
    if (equity > peak) peak = equity;
    const dd = equity <= 0 ? 1 : (peak - equity) / peak;
    if (dd > maxDd) maxDd = dd;
  }
  return Math.min(1, Math.max(0, maxDd));
}

export function clampDrawdown(dd: number): number {
  if (!Number.isFinite(dd) || dd < 0) return MIN_DRAWDOWN;
  return Math.min(1, Math.max(MIN_DRAWDOWN, dd));
}

export function boundedRiskAdjustedRoi(roi: number, maxDrawdown: number, tradeCount: number): number {
  if (!Number.isFinite(roi)) return 0;
  if (tradeCount < 2) return roi;
  return roi / clampDrawdown(maxDrawdown);
}

type ScoreLike = { roi: number; maxDrawdown: number; riskAdjRoi: number; tradeCount: number };

/** Returns a score with bounded drawdown and a defensible risk-adjusted ROI. */
export function normalizeScoreStats<T extends ScoreLike>(score: T, curve?: CurvePoint[]): T {
  if (!score) return score;
  const normalizedCurve = normalizeCurveUnits(curve, score.roi);
  const fromCurve = maxDrawdownFromCurve(normalizedCurve);
  const stored = Number(score.maxDrawdown);
  let dd: number;
  if (fromCurve !== null && normalizedCurve.length >= 2) {
    dd = clampDrawdown(fromCurve);
  } else {
    dd = clampDrawdown(stored);
  }
  // Keep an already-valid stored drawdown if it is larger than the curve-derived one
  // (e.g. synthetic curves) but never allow > 100%.
  if (Number.isFinite(stored) && stored > dd && stored <= 1) dd = stored;
  const trades = Number.isFinite(score.tradeCount) ? score.tradeCount : 0;
  const unchanged = dd === stored && trades >= 2;
  return {
    ...score,
    maxDrawdown: dd,
    riskAdjRoi: unchanged ? score.riskAdjRoi : boundedRiskAdjustedRoi(score.roi, dd, trades),
  };
}

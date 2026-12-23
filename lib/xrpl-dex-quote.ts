/**
 * XRPL DEX quote and pre-flight helpers, following the official XRPL Trading skill
 * (XRPLF/xrpl-dev-portal .claude/skills/xrpl-skills/xrpl-trading, see .agents/skills/xrpl-trading/).
 *
 * - book_offers can return offers the owner cannot fund; use taker_gets_funded / taker_pays_funded
 *   for size and drop offers whose funded size is 0 (trading.md 3.0).
 * - Price always comes from the original TakerGets / TakerPays.
 * - XRP amounts are drops strings; issued-currency amounts are { currency, issuer, value }.
 */

export type XrplAmount = string | { currency: string; issuer: string; value: string };

export interface BookOffer {
  TakerGets?: XrplAmount;
  TakerPays?: XrplAmount;
  taker_gets_funded?: XrplAmount;
  taker_pays_funded?: XrplAmount;
}

export interface FundedQuote {
  /** TakerPays per TakerGets of the best funded offer (original amounts), matching the panel's quote convention. */
  rate: number;
  /** Funded TakerGets depth across the returned offers, in TakerGets units. */
  fundedDepthIn: number;
  /** Offers that can actually trade (funded size > 0). */
  liveOffers: number;
  /** Offers dropped because their funded size was 0. */
  unfundedOffers: number;
}

/** Convert an XRPL amount to a number: XRP drops strings become XRP, IOUs use value. */
export function xrplAmountToNumber(amt: unknown): number {
  if (typeof amt === "string") return Number(amt) / 1_000_000;
  if (amt && typeof amt === "object" && "value" in amt) {
    return Number((amt as { value: string }).value);
  }
  return 0;
}

/** Funded size the taker can get from this offer (falls back to TakerGets when fully funded). */
export function fundedGets(o: BookOffer): number {
  return xrplAmountToNumber(o.taker_gets_funded ?? o.TakerGets);
}

/**
 * Rate = TakerPays / TakerGets of the best offer with funded size > 0 (book order is best first).
 * Returns null when no funded offer exists.
 */
export function quoteFromBookOffers(offers: BookOffer[]): FundedQuote | null {
  let best: BookOffer | null = null;
  let fundedDepthIn = 0;
  let liveOffers = 0;
  let unfundedOffers = 0;
  for (const o of offers) {
    const gets = xrplAmountToNumber(o.TakerGets);
    const pays = xrplAmountToNumber(o.TakerPays);
    if (!(gets > 0) || !(pays > 0)) continue;
    const funded = fundedGets(o);
    if (!(funded > 0)) {
      unfundedOffers += 1;
      continue;
    }
    liveOffers += 1;
    fundedDepthIn += Math.min(funded, gets);
    if (!best) best = o; // book_offers returns best quality first
  }
  if (!best) return null;
  const rate = xrplAmountToNumber(best.TakerGets) / xrplAmountToNumber(best.TakerPays);
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return { rate, fundedDepthIn, liveOffers, unfundedOffers };
}

/** XRP amount to a drops string without float drift. */
export function xrpToDropsString(xrp: number): string {
  return String(Math.round(xrp * 1_000_000));
}

export interface PreflightInput {
  side: "sell_xrp" | "buy_xrp";
  amountIn: number;
  currencyLabel: string;
  xrpBalanceDrops: number;
  ownerCount: number;
  reserveBaseXrp: number;
  reserveIncXrp: number;
  /** Trust lines held by the account (account_lines). */
  lines: Array<{ currency: string; account: string; balance: string }>;
  currency: string;
  issuer: string;
  feeDrops?: number;
}

export interface PreflightResult {
  ok: boolean;
  problems: string[];
  availableXrp: number;
}

/**
 * Pre-flight checks before the user is asked to sign (trading skill guardrails):
 * - selling an issued token requires holding it on a trust line to that issuer;
 * - the XRP left after the trade must still cover base reserve + owner reserves
 *   (plus one owner reserve for a trust line the ledger may auto-create when buying a token).
 */
export function preflightXrplOffer(i: PreflightInput): PreflightResult {
  const problems: string[] = [];
  const feeXrp = (i.feeDrops ?? 12) / 1_000_000;
  const balanceXrp = i.xrpBalanceDrops / 1_000_000;
  const line = i.lines.find((l) => l.account === i.issuer && (hexCurrency(l.currency) === hexCurrency(i.currency)));
  let ownerCount = i.ownerCount;

  if (i.side === "buy_xrp") {
    const held = line ? Number(line.balance) : 0;
    if (!line || !(held >= i.amountIn)) {
      problems.push(
        "Your account holds " + (line ? held.toFixed(6) : "0") + " " + i.currencyLabel +
          " from issuer " + i.issuer + ", which is less than the " + i.amountIn + " " + i.currencyLabel + " to sell.",
      );
    }
  } else if (!line) {
    ownerCount += 1; // buying a token with no trust line auto-creates one (ordinary issuers)
  }

  const reserved = i.reserveBaseXrp + ownerCount * i.reserveIncXrp;
  const spendXrp = i.side === "sell_xrp" ? i.amountIn : 0;
  const availableXrp = balanceXrp - reserved;
  if (balanceXrp - spendXrp - feeXrp < reserved) {
    problems.push(
      "Not enough XRP after reserves: balance " + balanceXrp.toFixed(6) + " XRP, reserve " + reserved.toFixed(6) +
        " XRP (" + i.reserveBaseXrp + " base + " + ownerCount + " x " + i.reserveIncXrp + " owner)" +
        (spendXrp ? ", selling " + spendXrp + " XRP" : "") + ". Available above reserve: " + Math.max(availableXrp, 0).toFixed(6) + " XRP.",
    );
  }
  return { ok: problems.length === 0, problems, availableXrp };
}

function hexCurrency(code: string): string {
  if (code.length === 40) return code.toUpperCase();
  if (code.length < 1 || code.length > 20) return code;
  let hex = "";
  for (const ch of code) hex += ch.charCodeAt(0).toString(16).padStart(2, "0");
  return (hex + "0".repeat(40 - hex.length)).toUpperCase();
}

// ---------------------------------------------------------------------------
// Size-aware funded-depth walk, mid-relative slippage, post-sign validation,
// RequireAuth and simulate diagnostics (XRPL Trading skill trading.md 3.3/3.4,
// wallet skill validated-result handling). Added 2026-12-22 for the standards audit.
// ---------------------------------------------------------------------------

/** Funded size the taker must pay into this offer (falls back to TakerPays when fully funded). */
export function fundedPays(o: BookOffer): number {
  if (o.taker_pays_funded !== undefined) return xrplAmountToNumber(o.taker_pays_funded);
  const gets = xrplAmountToNumber(o.TakerGets);
  const funded = fundedGets(o);
  const pays = xrplAmountToNumber(o.TakerPays);
  if (gets > 0 && funded < gets) return pays * (funded / gets);
  return pays;
}

export interface DepthWalk {
  /** Requested input size (TakerPays units). */
  amountIn: number;
  /** Input actually consumed by funded offers. */
  filledIn: number;
  /** Output received for filledIn (TakerGets units). */
  estimatedOut: number;
  /** Input that could not be filled from the returned funded depth. */
  unfilledIn: number;
  /** estimatedOut / filledIn (output per input), 0 when nothing fills. */
  effectiveRate: number;
  /** Output per input at the best funded offer. */
  bestRate: number;
  /** True when funded depth could not fill the whole requested size. */
  partial: boolean;
  offersUsed: number;
  liveOffers: number;
  unfundedOffers: number;
  /** Total funded input capacity across the returned offers. */
  inputDepth: number;
}

/**
 * Walk funded offers best-first and fill the requested input size.
 * Price of each offer comes from the original TakerGets / TakerPays; size comes from the funded fields.
 * Returns null when no funded offer exists.
 */
export function walkFundedBookDepth(offers: BookOffer[], amountIn: number): DepthWalk | null {
  let liveOffers = 0;
  let unfundedOffers = 0;
  let inputDepth = 0;
  let bestRate = 0;
  let remaining = Math.max(amountIn, 0);
  let filledIn = 0;
  let estimatedOut = 0;
  let offersUsed = 0;
  for (const o of offers) {
    const gets = xrplAmountToNumber(o.TakerGets);
    const pays = xrplAmountToNumber(o.TakerPays);
    if (!(gets > 0) || !(pays > 0)) continue;
    const outAvail = Math.min(fundedGets(o), gets);
    if (!(outAvail > 0)) {
      unfundedOffers += 1;
      continue;
    }
    liveOffers += 1;
    const rate = gets / pays; // output per input at this offer's original price
    if (bestRate === 0) bestRate = rate;
    const inAvail = Math.min(fundedPays(o) || outAvail / rate, outAvail / rate);
    inputDepth += inAvail;
    if (remaining <= 0) continue;
    const takeIn = Math.min(remaining, inAvail);
    if (takeIn <= 0) continue;
    filledIn += takeIn;
    estimatedOut += takeIn * rate;
    remaining -= takeIn;
    offersUsed += 1;
  }
  if (liveOffers === 0) return null;
  const unfilledIn = Math.max(amountIn - filledIn, 0);
  return {
    amountIn,
    filledIn,
    estimatedOut,
    unfilledIn,
    effectiveRate: filledIn > 0 ? estimatedOut / filledIn : 0,
    bestRate,
    partial: unfilledIn > Math.max(amountIn * 1e-9, 1e-12),
    offersUsed,
    liveOffers,
    unfundedOffers,
    inputDepth,
  };
}

/** Output-per-input price of the best funded offer on the opposite book, expressed in this book's direction. */
export function oppositeBestRate(oppositeOffers: BookOffer[]): number | null {
  for (const o of oppositeOffers) {
    const gets = xrplAmountToNumber(o.TakerGets);
    const pays = xrplAmountToNumber(o.TakerPays);
    if (!(gets > 0) || !(pays > 0)) continue;
    if (!(fundedGets(o) > 0)) continue;
    // Opposite book: TakerGets is our input asset, TakerPays is our output asset.
    return pays / gets;
  }
  return null;
}

/** Mid price (output per input) between the best funded offer on each side; null if either side is missing. */
export function midRate(bestThisSide: number | null, bestOppositeSide: number | null): number | null {
  if (!bestThisSide || !bestOppositeSide || !(bestThisSide > 0) || !(bestOppositeSide > 0)) return null;
  return (bestThisSide + bestOppositeSide) / 2;
}

/** Positive = worse than mid (paid more / received less). Fraction, e.g. 0.004 = 0.4%. */
export function midRelativeSlippage(effectiveRate: number, mid: number | null): number | null {
  if (!mid || !(mid > 0) || !(effectiveRate > 0)) return null;
  return (mid - effectiveRate) / mid;
}

/** Constant-product AMM output estimate including the pool trading fee (fee units: 1/100000). */
export function ammSwapOut(reserveIn: number, reserveOut: number, amountIn: number, tradingFee = 0): number {
  if (!(reserveIn > 0) || !(reserveOut > 0) || !(amountIn > 0)) return 0;
  const feeFraction = Math.min(Math.max(tradingFee, 0), 1000) / 100_000;
  const inAfterFee = amountIn * (1 - feeFraction);
  return (reserveOut * inAfterFee) / (reserveIn + inAfterFee);
}

export const LSF_REQUIRE_AUTH = 0x00040000;

export function issuerRequiresAuth(flags: unknown): boolean {
  const n = Number(flags ?? 0);
  return Number.isFinite(n) && (n & LSF_REQUIRE_AUTH) !== 0;
}

export interface TxOutcome {
  kind: "success" | "not_filled" | "pending";
  code?: string;
  message: string;
}

/** Interpret a validated XRPL tx result. Only tesSUCCESS on a validated ledger is success. */
export function interpretValidatedTx(tx: { validated?: boolean; meta?: unknown } | null | undefined): TxOutcome {
  if (!tx || tx.validated !== true) {
    return { kind: "pending", message: "Transaction is not validated yet." };
  }
  const meta = tx.meta as { TransactionResult?: string } | string | undefined;
  const code = meta && typeof meta === "object" ? meta.TransactionResult : undefined;
  if (code === "tesSUCCESS") {
    return { kind: "success", code, message: "Validated tesSUCCESS: the order was included in a validated ledger." };
  }
  if (!code) {
    return { kind: "pending", code, message: "Validated ledger result is missing metadata; check the hash on an XRPL explorer." };
  }
  if (code.startsWith("tec")) {
    const why = code === "tecKILLED"
      ? "tecKILLED: the Immediate-or-Cancel offer found nothing at or better than your minimum price, so nothing was filled."
      : code + ": the transaction was included in a validated ledger but failed.";
    return {
      kind: "not_filled",
      code,
      message: "Order did NOT fill. " + why + " The network fee was claimed. Do not resubmit automatically; refresh the quote first.",
    };
  }
  return {
    kind: "not_filled",
    code,
    message: "Order did NOT fill. " + code + ": the transaction failed" + (code.startsWith("tef") || code.startsWith("tem") ? " and was not applied" : "") + ".",
  };
}

/** Describe a simulate response; returns a problem string for non-tesSUCCESS results, or null when fine. */
export function describeSimulateResult(sim: Record<string, unknown> | null | undefined): string | null {
  if (!sim) return "Ledger simulation returned no result.";
  if (sim.status === "error" || typeof sim.error === "string") {
    const err = String(sim.error ?? "error");
    const msg = sim.error_message ? " (" + String(sim.error_message) + ")" : "";
    if (err === "unknownCmd" || err === "notImpl" || err === "noNetwork" || err === "noCurrent") return null; // unsupported / network: fall back to local checks
    return "Ledger simulation error: " + err + msg + ".";
  }
  const code = typeof sim.engine_result === "string" ? sim.engine_result : undefined;
  if (code && code !== "tesSUCCESS") {
    return "Ledger simulation returned " + code + (sim.engine_result_message ? " (" + String(sim.engine_result_message) + ")" : "") + ".";
  }
  return null;
}

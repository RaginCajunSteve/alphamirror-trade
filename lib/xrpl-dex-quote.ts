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

/**
 * Stellar (XLM) read-only helpers: endpoints, explorer links, StrKey decoding,
 * Horizon response parsing. No private keys, no signing, no transaction submission.
 */

export const STELLAR_PUBLIC_HORIZON_URL = "https://horizon.stellar.org";
export const STELLAR_PUBLIC_SOROBAN_RPC_URL = "https://mainnet.sorobanrpc.com";
export const STELLAR_EXPLORER_BASE = "https://stellar.expert/explorer/public";
export const STELLAR_NETWORK_PASSPHRASE = "Public Global Stellar Network ; September 2015";

/** 1 XLM = 10,000,000 stroops (7 decimal places for every Stellar asset amount). */
export const STELLAR_DECIMALS = 7;
export const STROOPS_PER_XLM = 10_000_000;
/** Base reserve observed on mainnet ledgers (5,000,000 stroops = 0.5 XLM). */
export const STELLAR_BASE_RESERVE_XLM = 0.5;

/** Canonical Circle USDC on Stellar (issuer home_domain circle.com, listed in circle.com stellar.toml). */
export const STELLAR_USDC = {
  code: "USDC",
  issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  sac: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
} as const;

function envValue(name: string): string | undefined {
  if (typeof process === "undefined" || !process.env) return undefined;
  const v = process.env[name]?.trim();
  return v ? v.replace(/\/+$/, "") : undefined;
}

/** Horizon base URL: STELLAR_HORIZON_URL override, else SDF public Horizon. */
export function stellarHorizonUrl(): string {
  return envValue("STELLAR_HORIZON_URL") ?? STELLAR_PUBLIC_HORIZON_URL;
}

/**
 * Soroban RPC base URL: STELLAR_SOROBAN_RPC_URL override, else public mainnet RPC.
 * Alchemy Stellar (https://stellar-mainnet.g.alchemy.com/v2/<KEY>) serves Soroban RPC only,
 * not Horizon REST, so it can be used here but not as STELLAR_HORIZON_URL.
 */
export function stellarSorobanRpcUrl(): string {
  return envValue("STELLAR_SOROBAN_RPC_URL") ?? STELLAR_PUBLIC_SOROBAN_RPC_URL;
}

export function stellarAccountExplorerUrl(address: string): string {
  return `${STELLAR_EXPLORER_BASE}/account/${encodeURIComponent(address)}`;
}

export function stellarTxExplorerUrl(txHash: string): string {
  return `${STELLAR_EXPLORER_BASE}/tx/${encodeURIComponent(txHash)}`;
}

export function stellarAssetExplorerUrl(code: string, issuer: string): string {
  return `${STELLAR_EXPLORER_BASE}/asset/${encodeURIComponent(code)}-${encodeURIComponent(issuer)}`;
}

// StrKey decoding lives in lib/validation.ts (import-free) so plain `node --test` runs can load it.
export {
  base32Decode,
  crc16Xmodem,
  decodeStellarStrKey,
  isStellarAccountId,
  isStellarContractId,
  isStellarMuxedAddress,
  STRKEY_VERSION,
} from "./validation";
export type { StrKeyKind } from "./validation";

// ---------------------------------------------------------------------------
// Horizon parsing
// ---------------------------------------------------------------------------

export interface HorizonBalance {
  balance: string;
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  limit?: string;
  selling_liabilities?: string;
  buying_liabilities?: string;
  is_authorized?: boolean;
  liquidity_pool_id?: string;
}

export interface HorizonAccount {
  account_id?: string;
  sequence?: string;
  subentry_count?: number;
  num_sponsoring?: number;
  num_sponsored?: number;
  home_domain?: string;
  last_modified_time?: string;
  balances?: HorizonBalance[];
  signers?: Array<{ key: string; weight: number; type: string }>;
}

export interface StellarBalanceView {
  asset: string;
  code: string;
  issuer: string | null;
  balance: number;
  limit: number | null;
  sellingLiabilities: number;
  isNative: boolean;
  isPoolShare: boolean;
  authorized: boolean | null;
  canonical: "USDC" | null;
  explorerUrl: string | null;
}

export function stroopsToXlm(stroops: number | bigint): number {
  return Number(stroops) / STROOPS_PER_XLM;
}

function num(v: string | undefined | null): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export function parseStellarBalances(balances: HorizonBalance[] | undefined): StellarBalanceView[] {
  const out: StellarBalanceView[] = [];
  for (const b of balances ?? []) {
    if (b.asset_type === "native") {
      out.push({
        asset: "XLM",
        code: "XLM",
        issuer: null,
        balance: num(b.balance),
        limit: null,
        sellingLiabilities: num(b.selling_liabilities),
        isNative: true,
        isPoolShare: false,
        authorized: null,
        canonical: null,
        explorerUrl: null,
      });
      continue;
    }
    if (b.asset_type === "liquidity_pool_shares") {
      out.push({
        asset: "Pool share",
        code: "Pool share",
        issuer: null,
        balance: num(b.balance),
        limit: b.limit ? num(b.limit) : null,
        sellingLiabilities: 0,
        isNative: false,
        isPoolShare: true,
        authorized: null,
        canonical: null,
        explorerUrl: null,
      });
      continue;
    }
    const code = b.asset_code ?? "?";
    const issuer = b.asset_issuer ?? "";
    out.push({
      asset: `${code}`,
      code,
      issuer,
      balance: num(b.balance),
      limit: b.limit ? num(b.limit) : null,
      sellingLiabilities: num(b.selling_liabilities),
      isNative: false,
      isPoolShare: false,
      authorized: typeof b.is_authorized === "boolean" ? b.is_authorized : null,
      canonical: code === STELLAR_USDC.code && issuer === STELLAR_USDC.issuer ? "USDC" : null,
      explorerUrl: issuer ? stellarAssetExplorerUrl(code, issuer) : null,
    });
  }
  // Native first, then largest balances.
  return out.sort((a, b) => (a.isNative === b.isNative ? b.balance - a.balance : a.isNative ? -1 : 1));
}

/**
 * Minimum XLM balance = (2 + subentries + sponsoring - sponsored) * base reserve.
 * Pool-share trustlines count as two subentries, which Horizon already reflects in subentry_count.
 */
export function stellarMinimumBalanceXlm(account: Pick<HorizonAccount, "subentry_count" | "num_sponsoring" | "num_sponsored">): number {
  const entries = 2 + (account.subentry_count ?? 0) + (account.num_sponsoring ?? 0) - (account.num_sponsored ?? 0);
  return Math.max(0, entries) * STELLAR_BASE_RESERVE_XLM;
}

export interface HorizonPaymentRecord {
  id?: string;
  type: string;
  created_at?: string;
  transaction_hash?: string;
  transaction_successful?: boolean;
  from?: string;
  to?: string;
  account?: string;
  funder?: string;
  into?: string;
  source_account?: string;
  amount?: string;
  starting_balance?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  source_amount?: string;
  source_asset_type?: string;
  source_asset_code?: string;
  source_asset_issuer?: string;
}

export interface StellarPaymentView {
  id: string;
  type: string;
  timestamp: string | null;
  txHash: string | null;
  explorerUrl: string | null;
  direction: "IN" | "OUT" | "SELF";
  counterparty: string | null;
  amount: number;
  asset: string;
  assetIssuer: string | null;
  /** For path payments: what the sender paid. */
  sourceAmount: number | null;
  sourceAsset: string | null;
  isSwap: boolean;
}

function assetLabel(type: string | undefined, code: string | undefined): string {
  return !type || type === "native" ? "XLM" : code ?? "?";
}

export function parseStellarPayments(records: HorizonPaymentRecord[] | undefined, address: string): StellarPaymentView[] {
  const out: StellarPaymentView[] = [];
  for (const p of records ?? []) {
    if (p.transaction_successful === false) continue;
    let from: string | undefined;
    let to: string | undefined;
    let amount = 0;
    let asset = "XLM";
    let issuer: string | null = null;
    let sourceAmount: number | null = null;
    let sourceAsset: string | null = null;
    let isSwap = false;
    switch (p.type) {
      case "payment":
        from = p.from;
        to = p.to;
        amount = num(p.amount);
        asset = assetLabel(p.asset_type, p.asset_code);
        issuer = p.asset_issuer ?? null;
        break;
      case "path_payment_strict_send":
      case "path_payment_strict_receive":
        from = p.from;
        to = p.to;
        amount = num(p.amount);
        asset = assetLabel(p.asset_type, p.asset_code);
        issuer = p.asset_issuer ?? null;
        sourceAmount = p.source_amount != null ? num(p.source_amount) : null;
        sourceAsset = assetLabel(p.source_asset_type, p.source_asset_code);
        isSwap = true;
        break;
      case "create_account":
        from = p.funder;
        to = p.account;
        amount = num(p.starting_balance);
        break;
      case "account_merge":
        from = p.account ?? p.source_account;
        to = p.into;
        break;
      default:
        continue;
    }
    const direction: StellarPaymentView["direction"] =
      from === address && to === address ? "SELF" : to === address ? "IN" : "OUT";
    const counterparty = direction === "IN" ? from ?? null : to ?? null;
    out.push({
      id: p.id ?? p.transaction_hash ?? String(out.length),
      type: p.type,
      timestamp: p.created_at ?? null,
      txHash: p.transaction_hash ?? null,
      explorerUrl: p.transaction_hash ? stellarTxExplorerUrl(p.transaction_hash) : null,
      direction,
      counterparty: counterparty === address ? null : counterparty,
      amount,
      asset,
      assetIssuer: issuer,
      sourceAmount,
      sourceAsset,
      isSwap,
    });
  }
  return out;
}

export interface HorizonTradeRecord {
  id: string;
  ledger_close_time?: string;
  trade_type?: "orderbook" | "liquidity_pool" | string;
  base_account?: string;
  base_amount: string;
  base_asset_type?: string;
  base_asset_code?: string;
  base_asset_issuer?: string;
  base_is_seller?: boolean;
  counter_account?: string;
  counter_amount: string;
  counter_asset_type?: string;
  counter_asset_code?: string;
  counter_asset_issuer?: string;
  base_liquidity_pool_id?: string;
  counter_liquidity_pool_id?: string;
}

export interface StellarTradeView {
  id: string;
  timestamp: string | null;
  venue: "SDEX order book" | "Liquidity pool";
  role: "maker" | "taker" | "swap";
  soldAmount: number;
  soldAsset: string;
  boughtAmount: number;
  boughtAsset: string;
  counterparty: string | null;
}

/**
 * Horizon trade records are written from the taker's perspective: base_* is what the taker sold.
 * For an account on the counter side the direction is reversed.
 */
export function parseStellarTrades(records: HorizonTradeRecord[] | undefined, address: string): StellarTradeView[] {
  const out: StellarTradeView[] = [];
  for (const t of records ?? []) {
    const base = { amount: num(t.base_amount), asset: assetLabel(t.base_asset_type, t.base_asset_code) };
    const counter = { amount: num(t.counter_amount), asset: assetLabel(t.counter_asset_type, t.counter_asset_code) };
    const isBase = t.base_account === address;
    const isCounter = !isBase && t.counter_account === address;
    if (!isBase && !isCounter) continue;
    // base_is_seller tells whether the base side sold the base asset (default true when absent).
    const baseSold = t.base_is_seller !== false;
    const accountSoldBase = isBase ? baseSold : !baseSold;
    const sold = accountSoldBase ? base : counter;
    const bought = accountSoldBase ? counter : base;
    const pool = t.trade_type === "liquidity_pool";
    out.push({
      id: t.id,
      timestamp: t.ledger_close_time ?? null,
      venue: pool ? "Liquidity pool" : "SDEX order book",
      role: pool ? "swap" : isBase ? "taker" : "maker",
      soldAmount: sold.amount,
      soldAsset: sold.asset,
      boughtAmount: bought.amount,
      boughtAsset: bought.asset,
      counterparty: pool ? t.counter_liquidity_pool_id ?? t.base_liquidity_pool_id ?? null : isBase ? t.counter_account ?? null : t.base_account ?? null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Read-only Horizon fetch with timeout
// ---------------------------------------------------------------------------

export class StellarHorizonError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function horizonGet<T>(
  path: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch; baseUrl?: string } = {},
): Promise<T> {
  const { timeoutMs = 8000, fetchImpl = fetch, baseUrl = stellarHorizonUrl() } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl}${path}`, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (res.status === 404) throw new StellarHorizonError("Account not found on Stellar mainnet (not funded yet).", 404);
    if (!res.ok) throw new StellarHorizonError(`Horizon responded HTTP ${res.status}`, res.status);
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof StellarHorizonError) throw err;
    if (err instanceof Error && err.name === "AbortError") {
      throw new StellarHorizonError("Horizon request timed out.", 504);
    }
    throw new StellarHorizonError(err instanceof Error ? err.message : "Horizon request failed.", 502);
  } finally {
    clearTimeout(timer);
  }
}

/** Trades page size for the wallet snapshot (smaller pages keep Horizon responsive). */
export const STELLAR_TRADES_PAGE_LIMIT = 10;
/** Backoff before the single trades retry. */
export const STELLAR_TRADES_RETRY_BACKOFF_MS = 450;

function isTransientHorizonError(err: unknown): boolean {
  if (!(err instanceof StellarHorizonError)) return true;
  // 504 = timeout/abort, 502 = network error, 429 = rate limited, 5xx = Horizon unavailable.
  return err.status === 429 || err.status >= 500;
}

/**
 * GET with one retry on transient failures (HTTP 5xx, 429, timeout/abort, network error).
 * Non-transient errors (e.g. 404) are not retried. Throws the last error if both attempts fail.
 */
export async function horizonGetWithRetry<T>(
  path: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch; baseUrl?: string; backoffMs?: number } = {},
): Promise<T> {
  try {
    return await horizonGet<T>(path, options);
  } catch (err) {
    if (!isTransientHorizonError(err)) throw err;
    await new Promise((resolve) => setTimeout(resolve, options.backoffMs ?? STELLAR_TRADES_RETRY_BACKOFF_MS));
    return await horizonGet<T>(path, options);
  }
}

export interface StellarWalletSnapshot {
  chain: "stellar";
  address: string;
  exists: boolean;
  explorerUrl: string;
  xlmBalance: number;
  xlmAvailable: number;
  minimumBalanceXlm: number;
  subentryCount: number;
  trustlineCount: number;
  homeDomain: string | null;
  lastModified: string | null;
  balances: StellarBalanceView[];
  payments: StellarPaymentView[];
  trades: StellarTradeView[];
  tradeCountObserved: number;
  horizonUrl: string;
  warnings: string[];
  fetchedAt: string;
}

interface HorizonCollection<T> {
  _embedded?: { records?: T[] };
}

export async function fetchStellarWalletSnapshot(
  address: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch; limit?: number } = {},
): Promise<StellarWalletSnapshot> {
  const limit = Math.min(Math.max(options.limit ?? 25, 1), 50);
  const tradesLimit = Math.min(limit, STELLAR_TRADES_PAGE_LIMIT);
  const id = encodeURIComponent(address);
  const base = { timeoutMs: options.timeoutMs ?? 8000, fetchImpl: options.fetchImpl };
  const warnings: string[] = [];
  const explorerUrl = stellarAccountExplorerUrl(address);

  let account: HorizonAccount | null = null;
  try {
    account = await horizonGet<HorizonAccount>(`/accounts/${id}`, base);
  } catch (err) {
    if (err instanceof StellarHorizonError && err.status === 404) {
      return {
        chain: "stellar",
        address,
        exists: false,
        explorerUrl,
        xlmBalance: 0,
        xlmAvailable: 0,
        minimumBalanceXlm: 0,
        subentryCount: 0,
        trustlineCount: 0,
        homeDomain: null,
        lastModified: null,
        balances: [],
        payments: [],
        trades: [],
        tradeCountObserved: 0,
        horizonUrl: stellarHorizonUrl(),
        warnings: ["Account not found on Stellar mainnet (not funded yet)."],
        fetchedAt: new Date().toISOString(),
      };
    }
    throw err;
  }

  const [paymentsRes, tradesRes] = await Promise.allSettled([
    horizonGet<HorizonCollection<HorizonPaymentRecord>>(`/accounts/${id}/payments?order=desc&limit=${limit}`, base),
    horizonGetWithRetry<HorizonCollection<HorizonTradeRecord>>(`/accounts/${id}/trades?order=desc&limit=${tradesLimit}`, base),
  ]);
  let payments: StellarPaymentView[] = [];
  let trades: StellarTradeView[] = [];
  if (paymentsRes.status === "fulfilled") {
    payments = parseStellarPayments(paymentsRes.value._embedded?.records, address);
  } else {
    warnings.push("Recent payments could not be loaded from Horizon.");
  }
  if (tradesRes.status === "fulfilled") {
    trades = parseStellarTrades(tradesRes.value._embedded?.records, address);
  } else {
    warnings.push("Recent SDEX / liquidity-pool trades could not be loaded from Horizon.");
  }

  const balances = parseStellarBalances(account.balances);
  const xlmBalance = balances.find((b) => b.isNative)?.balance ?? 0;
  const minimumBalanceXlm = stellarMinimumBalanceXlm(account);
  const nativeRaw = (account.balances ?? []).find((b) => b.asset_type === "native");
  const xlmAvailable = Math.max(0, xlmBalance - minimumBalanceXlm - num(nativeRaw?.selling_liabilities));

  return {
    chain: "stellar",
    address,
    exists: true,
    explorerUrl,
    xlmBalance,
    xlmAvailable,
    minimumBalanceXlm,
    subentryCount: account.subentry_count ?? 0,
    trustlineCount: balances.filter((b) => !b.isNative).length,
    homeDomain: account.home_domain ?? null,
    lastModified: account.last_modified_time ?? null,
    balances,
    payments,
    trades,
    tradeCountObserved: trades.length,
    horizonUrl: stellarHorizonUrl(),
    warnings,
    fetchedAt: new Date().toISOString(),
  };
}

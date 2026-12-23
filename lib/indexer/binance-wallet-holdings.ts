import type { KvBinding } from "../data-adapter";
import type { Chain } from "../types";

/**
 * Wallet holdings / active positions from Binance Web3, the public endpoint used by the
 * official `query-address-info` skill (positions) that `binance-wallet-tracker` builds on.
 * Read-only. Complements the existing RPC/Helius/Alchemy/Tron/XRPL scans; failures return null.
 */
export const BINANCE_POSITIONS_URL =
  "https://web3.binance.com/bapi/defi/v3/public/wallet-direct/buw/wallet/address/pnl/active-position-list/ai";
const TIMEOUT_MS = 4_000;
const FRESH_MS = 10 * 60_000;
const KV_TTL_SECONDS = 3600;
const MAX_ROWS = 15;

export const BINANCE_CHAIN_IDS: Partial<Record<Chain, string>> = {
  bsc: "56",
  ethereum: "1",
  base: "8453",
  solana: "CT_501",
};

export type BinanceHolding = {
  symbol: string;
  name: string;
  contractAddress: string;
  quantity: number;
  priceUsd: number | null;
  valueUsd: number | null;
  change24hPct: number | null;
  riskLevel: string | null;
};

export type BinanceHoldingsResult = {
  chain: Chain;
  chainId: string;
  address: string;
  holdings: BinanceHolding[];
  totalValueUsd: number;
  fetchedAt: string;
  source: "binance-web3";
};

const memory = new Map<string, { at: number; data: BinanceHoldingsResult }>();

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

export function pickBinanceChain(address: string, chains: Chain[]): Chain | null {
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) return "solana";
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
  for (const c of chains) if (BINANCE_CHAIN_IDS[c] && c !== "solana") return c;
  return null;
}

export function mapHoldings(list: unknown): BinanceHolding[] {
  if (!Array.isArray(list)) return [];
  const rows: BinanceHolding[] = [];
  for (const raw of list) {
    const r = raw as Record<string, unknown>;
    const qty = num(r.remainQty);
    if (qty === null || qty <= 0) continue;
    const price = num(r.price);
    rows.push({
      symbol: typeof r.symbol === "string" ? r.symbol : "?",
      name: typeof r.name === "string" ? r.name : "",
      contractAddress: typeof r.contractAddress === "string" ? r.contractAddress : "",
      quantity: qty,
      priceUsd: price,
      valueUsd: price !== null ? qty * price : null,
      change24hPct: num(r.percentChange24h),
      riskLevel: typeof r.riskLevel === "string" ? r.riskLevel : null,
    });
  }
  rows.sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));
  return rows;
}

export async function getBinanceHoldings(
  address: string,
  chains: Chain[],
  ctx: { kv?: KvBinding | null; fetchImpl?: typeof fetch; now?: number } = {},
): Promise<BinanceHoldingsResult | null> {
  let staleOuter: BinanceHoldingsResult | null = null;
  try {
    const chain = pickBinanceChain(address, chains);
    if (!chain) return null;
    const chainId = BINANCE_CHAIN_IDS[chain]!;
    const norm = chain === "solana" ? address : address.toLowerCase();
    const key = `binance-holdings:v1:${chainId}:${norm}`;
    const now = ctx.now ?? Date.now();

    const mem = memory.get(key);
    if (mem && now - mem.at < FRESH_MS) return mem.data;
    if (ctx.kv) {
      try {
        const stored = (await ctx.kv.get(key, "json")) as { at: number; data: BinanceHoldingsResult } | null;
        if (stored && Number.isFinite(stored.at) && now - stored.at < FRESH_MS && Array.isArray(stored.data?.holdings)) {
          memory.set(key, stored);
          return stored.data;
        }
      } catch {
        // ignore cache read errors
      }
    }

    let stale: BinanceHoldingsResult | null = null;
    if (ctx.kv) {
      try {
        const stored = (await ctx.kv.get(key, "json")) as { at: number; data: BinanceHoldingsResult } | null;
        if (stored && Array.isArray(stored.data?.holdings)) stale = stored.data;
        staleOuter = stale;
      } catch {
        // ignore
      }
    }
    const qs = new URLSearchParams({ chainId, address: norm, offset: "0" });
    const res = await (ctx.fetchImpl ?? fetch)(`${BINANCE_POSITIONS_URL}?${qs}`, {
      headers: {
        clienttype: "web",
        clientversion: "1.2.0",
        "Accept-Encoding": "identity",
        "User-Agent": "binance-web3/1.4 (Skill)",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return stale;
    const body = (await res.json()) as { code?: string; data?: { list?: unknown } };
    if (body?.code !== "000000") return stale;
    const all = mapHoldings(body.data?.list);
    const data: BinanceHoldingsResult = {
      chain,
      chainId,
      address: norm,
      holdings: all.slice(0, MAX_ROWS),
      totalValueUsd: Number(all.reduce((s, h) => s + (h.valueUsd ?? 0), 0).toFixed(2)),
      fetchedAt: new Date(now).toISOString(),
      source: "binance-web3",
    };
    const entry = { at: now, data };
    memory.set(key, entry);
    if (ctx.kv) {
      try {
        await ctx.kv.put(key, JSON.stringify(entry), { expirationTtl: KV_TTL_SECONDS });
      } catch {
        // ignore cache write errors
      }
    }
    return data;
  } catch {
    return staleOuter;
  }
}

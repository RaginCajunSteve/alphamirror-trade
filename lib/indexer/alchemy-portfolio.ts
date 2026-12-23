import type { KvBinding } from "@/lib/data-adapter";
import type { Chain } from "@/lib/types";
import { ALCHEMY_CHAIN_SLUG } from "./shared/rpc-endpoints.mjs";
import { getIndexerEnv } from "./rpc-client";

const FRESH_MS = 10 * 60_000;
const KV_TTL_SECONDS = 3600;
const MAX_NETWORKS_PER_CALL = 5;
const MAX_TOKENS = 25;
const TIMEOUT_MS = 8_000;

export type PortfolioHolding = {
  chain: Chain;
  network: string;
  tokenAddress: string | null;
  symbol: string;
  name: string;
  quantity: number;
  priceUsd: number | null;
  valueUsd: number | null;
};

export type PortfolioResult = {
  address: string;
  holdings: PortfolioHolding[];
  totalValueUsd: number;
  fetchedAt: string;
  source: "alchemy-portfolio";
};

const memory = new Map<string, { at: number; data: PortfolioResult }>();

const NETWORK_TO_CHAIN = Object.fromEntries(
  Object.entries(ALCHEMY_CHAIN_SLUG).map(([chain, slug]) => [slug, chain]),
) as Record<string, Chain>;

function hexToQty(raw: string | null | undefined, decimals: number): number {
  if (!raw) return 0;
  try {
    const value = BigInt(raw);
    const base = BigInt(10) ** BigInt(Math.max(0, Math.min(decimals, 36)));
    return Number(value) / Number(base);
  } catch {
    return 0;
  }
}

function nativeMeta(chain: Chain): { symbol: string; decimals: number; name: string } {
  if (chain === "bsc") return { symbol: "BNB", decimals: 18, name: "BNB" };
  if (chain === "polygon") return { symbol: "POL", decimals: 18, name: "POL" };
  if (chain === "avalanche") return { symbol: "AVAX", decimals: 18, name: "Avalanche" };
  return { symbol: "ETH", decimals: 18, name: "Ether" };
}

export function mapPortfolioTokens(tokens: unknown): PortfolioHolding[] {
  if (!Array.isArray(tokens)) return [];
  const rows: PortfolioHolding[] = [];
  for (const raw of tokens) {
    const row = raw as Record<string, unknown>;
    const network = typeof row.network === "string" ? row.network : "";
    const chain = NETWORK_TO_CHAIN[network];
    if (!chain) continue;
    const tokenAddress = typeof row.tokenAddress === "string" ? row.tokenAddress : null;
    const meta = (row.tokenMetadata ?? {}) as Record<string, unknown>;
    const native = nativeMeta(chain);
    const decimals = Number(meta.decimals ?? (tokenAddress ? 18 : native.decimals));
    const quantity = hexToQty(typeof row.tokenBalance === "string" ? row.tokenBalance : "0x0", decimals);
    if (!(quantity > 0)) continue;
    const prices = Array.isArray(row.tokenPrices) ? row.tokenPrices : [];
    const usd = prices.find((p) => (p as { currency?: string }).currency === "usd") as
      | { value?: string }
      | undefined;
    const priceUsd = usd?.value != null && Number.isFinite(Number(usd.value)) ? Number(usd.value) : null;
    rows.push({
      chain,
      network,
      tokenAddress,
      symbol: typeof meta.symbol === "string" && meta.symbol ? meta.symbol : tokenAddress ? "TOKEN" : native.symbol,
      name: typeof meta.name === "string" && meta.name ? meta.name : tokenAddress ? "" : native.name,
      quantity,
      priceUsd,
      valueUsd: priceUsd !== null ? Number((quantity * priceUsd).toFixed(2)) : null,
    });
  }
  rows.sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));
  return rows.slice(0, MAX_TOKENS);
}

async function fetchPricesByAddress(
  apiKey: string,
  holdings: PortfolioHolding[],
): Promise<PortfolioHolding[]> {
  const missing = holdings.filter((h) => h.priceUsd === null);
  if (!missing.length) return holdings;
  const body = {
    addresses: missing.slice(0, 25).map((h) => ({
      network: h.network,
      address: h.tokenAddress ?? "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    })),
  };
  try {
    const res = await fetch(`https://api.g.alchemy.com/prices/v1/${apiKey}/tokens/by-address`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return holdings;
    const json = (await res.json()) as { data?: Array<{ network?: string; address?: string; prices?: Array<{ currency?: string; value?: string }> }> };
    const priceMap = new Map<string, number>();
    for (const row of json.data ?? []) {
      const usd = row.prices?.find((p) => p.currency === "usd")?.value;
      if (usd != null && Number.isFinite(Number(usd))) {
        priceMap.set(`${row.network}:${(row.address ?? "").toLowerCase()}`, Number(usd));
      }
    }
    return holdings.map((h) => {
      if (h.priceUsd !== null) return h;
      const key = `${h.network}:${(h.tokenAddress ?? "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee").toLowerCase()}`;
      const priceUsd = priceMap.get(key) ?? null;
      return {
        ...h,
        priceUsd,
        valueUsd: priceUsd !== null ? Number((h.quantity * priceUsd).toFixed(2)) : null,
      };
    });
  } catch {
    return holdings;
  }
}

export async function getAlchemyPortfolio(
  address: string,
  chains: Chain[],
  ctx: { kv?: KvBinding | null; now?: number } = {},
): Promise<PortfolioResult | null> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return null;
  const networks = chains
    .map((chain) => (ALCHEMY_CHAIN_SLUG as Record<string, string>)[chain])
    .filter(Boolean)
    .slice(0, 10);
  if (!networks.length) return null;

  const now = ctx.now ?? Date.now();
  const key = `alchemy-portfolio:v1:${address.toLowerCase()}:${networks.slice().sort().join(",")}`;
  const mem = memory.get(key);
  if (mem && now - mem.at < FRESH_MS) return mem.data;
  if (ctx.kv) {
    try {
      const stored = (await ctx.kv.get(key, "json")) as { at: number; data: PortfolioResult } | null;
      if (stored && now - stored.at < FRESH_MS && Array.isArray(stored.data?.holdings)) {
        memory.set(key, stored);
        return stored.data;
      }
    } catch {
      // Cache miss falls through to a live fetch.
    }
  }

  const env = await getIndexerEnv();
  const apiKey = env.ALCHEMY_API_KEY?.trim();
  if (!apiKey) return null;

  const tokens: unknown[] = [];
  for (let i = 0; i < networks.length; i += MAX_NETWORKS_PER_CALL) {
    const batch = networks.slice(i, i + MAX_NETWORKS_PER_CALL);
    const res = await fetch(`https://api.g.alchemy.com/data/v1/${apiKey}/assets/tokens/by-address`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        addresses: [{ address, networks: batch }],
        withMetadata: true,
        withPrices: true,
        includeNativeTokens: true,
        includeErc20Tokens: true,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) continue;
    const json = (await res.json()) as { data?: { tokens?: unknown[] } };
    if (Array.isArray(json.data?.tokens)) tokens.push(...json.data.tokens);
  }

  let holdings = mapPortfolioTokens(tokens);
  holdings = await fetchPricesByAddress(apiKey, holdings);
  const data: PortfolioResult = {
    address: address.toLowerCase(),
    holdings,
    totalValueUsd: Number(holdings.reduce((sum, h) => sum + (h.valueUsd ?? 0), 0).toFixed(2)),
    fetchedAt: new Date(now).toISOString(),
    source: "alchemy-portfolio",
  };
  const entry = { at: now, data };
  memory.set(key, entry);
  if (ctx.kv) {
    try {
      await ctx.kv.put(key, JSON.stringify(entry), { expirationTtl: KV_TTL_SECONDS });
    } catch {
      // Ignore cache write failures.
    }
  }
  return data;
}

export function resetAlchemyPortfolioCache() {
  memory.clear();
}

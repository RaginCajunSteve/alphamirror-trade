import type { KvBinding } from "../data-adapter";
import type { Chain, EquityPoint, WalletScore, Window } from "../types";
import type { EnrichedWallet, LeaderboardResponse } from "./leaderboard";
import type { WalletEnrichment } from "./enrich";

/**
 * BSC leaderboard wallets from Binance Web3's on-chain trader leaderboard, the address
 * source that the official `binance-onchain-copy-trader` skill uses
 * (`baw leaderboard query -c 56`). The underlying public endpoint needs no login.
 * Read-only discovery: nothing here signs, trades, or copies.
 */
export const BINANCE_BSC_LEADERBOARD_URL =
  "https://web3.binance.com/bapi/defi/v1/public/wallet-direct/market/leaderboard/query";
export const BINANCE_BSC_SOURCE = "binance-web3-leaderboard";
const KV_KEY = "binance-bsc-leaderboard:v1";
const ALLOW_EDGE_REFRESH = false;
const FRESH_MS = 30 * 60_000;
const KV_TTL_SECONDS = 6 * 3600;
const FETCH_TIMEOUT_MS = 4_000;
const MAX_WALLETS = 30;
const MIN_TRADES = 5;
const BSC_CHAIN_ID = "56";
const EVM_RE = /^0x[0-9a-fA-F]{40}$/;

type BinanceRow = {
  address?: unknown;
  realizedPnlPercent?: unknown;
  winRate?: unknown;
  totalVolume?: unknown;
  totalTxCnt?: unknown;
  sellTxCnt?: unknown;
  dailyPNL?: unknown;
  addressLabel?: unknown;
  tags?: unknown;
  genericAddressTagList?: unknown;
  avgBuyVolume?: unknown;
  tokenDistribution?: unknown;
  realizedPnl?: unknown;
};

export type BinanceBscWallet = EnrichedWallet & {
  discoverySource: typeof BINANCE_BSC_SOURCE;
  binanceStats: {
    period: string;
    realizedPnlUsd: number | null;
    label: string | null;
  };
  binanceLeaderboardScore: ReturnType<typeof scoreBinanceLeaderboardRow>;
};

type CacheEntry = { fetchedAt: number; periods: Record<string, BinanceRow[]> };

let memory: CacheEntry | null = null;
let inFlight: Promise<CacheEntry | null> | null = null;

function num(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

async function fetchPage(period: "7d" | "30d" | "90d", pageNo: number, fetchImpl: typeof fetch): Promise<BinanceRow[]> {
  const url = `${BINANCE_BSC_LEADERBOARD_URL}?chainId=${BSC_CHAIN_ID}&period=${period}&tag=ALL&sortBy=0&orderBy=0&pageNo=${pageNo}&pageSize=20`;
  const res = await fetchImpl(url, {
    headers: { "Accept-Encoding": "identity", "User-Agent": "alphamirror-binance-web3/1.0", Accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`binance leaderboard HTTP ${res.status}`);
  const body = (await res.json()) as { code?: string; data?: { data?: unknown } };
  if (body?.code !== "000000" || !Array.isArray(body?.data?.data)) throw new Error("binance leaderboard bad payload");
  return body.data.data as BinanceRow[];
}

async function fetchPeriod(period: "7d" | "30d" | "90d", fetchImpl: typeof fetch): Promise<BinanceRow[]> {
  const pages = await Promise.allSettled([fetchPage(period, 0, fetchImpl), fetchPage(period, 2, fetchImpl)]);
  const rows: BinanceRow[] = [];
  const seen = new Set<string>();
  let ok = false;
  for (const p of pages) {
    if (p.status !== "fulfilled") continue;
    ok = true;
    for (const r of p.value) {
      const a = typeof r.address === "string" ? r.address.toLowerCase() : "";
      if (!a || seen.has(a)) continue;
      seen.add(a);
      rows.push(r);
    }
  }
  if (!ok) throw new Error("binance leaderboard unavailable");
  return rows;
}

async function refresh(kv: KvBinding | null | undefined, fetchImpl: typeof fetch, now: number): Promise<CacheEntry | null> {
  const results = await Promise.allSettled([
    fetchPeriod("30d", fetchImpl),
    fetchPeriod("90d", fetchImpl),
    fetchPeriod("7d", fetchImpl),
  ]);
  const periods: Record<string, BinanceRow[]> = {};
  (["30d", "90d", "7d"] as const).forEach((p, i) => {
    const r = results[i];
    if (r.status === "fulfilled") periods[p] = r.value;
  });
  if (Object.keys(periods).length === 0) return null;
  const entry: CacheEntry = { fetchedAt: now, periods };
  memory = entry;
  if (kv) {
    try {
      await kv.put(KV_KEY, JSON.stringify(entry), { expirationTtl: KV_TTL_SECONDS });
    } catch {
      // Cache write failure must not break the leaderboard.
    }
  }
  return entry;
}

async function loadEntry(
  kv: KvBinding | null | undefined,
  opts: { fetchImpl?: typeof fetch; now?: number; waitUntil?: (p: Promise<void>) => void } = {},
): Promise<CacheEntry | null> {
  const now = opts.now ?? Date.now();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const startRefresh = () => {
    if (!inFlight) inFlight = refresh(kv, fetchImpl, now).catch(() => null).finally(() => { inFlight = null; });
    return inFlight;
  };

  if (memory && now - memory.fetchedAt < FRESH_MS) return memory;
  if (kv) {
    try {
      const stored = (await kv.get(KV_KEY, "json")) as CacheEntry | null;
      if (stored && Number.isFinite(stored.fetchedAt) && stored.periods && typeof stored.periods === "object") {
        memory = stored;
        // Served regardless of age: Binance Web3 refuses the Cloudflare edge (HTTP 403), so the
        // GitHub Actions sync (.github/workflows/binance-web3-kv-sync.yml) keeps this entry fresh.
        if (now - stored.fetchedAt < FRESH_MS || !ALLOW_EDGE_REFRESH) return stored;
        // Stale: serve it and refresh in the background when possible.
        const task = startRefresh().then(() => {});
        if (opts.waitUntil) {
          try { opts.waitUntil(task); } catch { /* ignore */ }
        }
        return stored;
      }
    } catch {
      // Fall through to a live fetch.
    }
  }
  if (memory) {
    const task = startRefresh().then(() => {});
    if (opts.waitUntil) {
      try { opts.waitUntil(task); } catch { /* ignore */ }
    }
    return memory;
  }
  return startRefresh();
}

function curveFromDaily(daily: unknown): EquityPoint[] {
  if (!Array.isArray(daily)) return [];
  const pts = daily
    .map((d) => ({ date: String((d as { dt?: unknown })?.dt ?? ""), pnl: num((d as { realizedPnl?: unknown })?.realizedPnl) }))
    .filter((d) => d.date && d.pnl !== null) as { date: string; pnl: number }[];
  pts.sort((a, b) => a.date.localeCompare(b.date));
  let cum = 0;
  return pts.map((d) => {
    cum += d.pnl;
    return { date: d.date, cumulativePnlPct: Number(cum.toFixed(2)) };
  });
}

/** Max peak-to-trough drop of cumulative realized PnL (USD), relative to the peak, bounded to [0, 1]. */
function drawdownFromCurve(curve: EquityPoint[]): number {
  let peak = 0;
  let maxDd = 0;
  for (const p of curve) {
    if (p.cumulativePnlPct > peak) peak = p.cumulativePnlPct;
    if (peak > 0) maxDd = Math.max(maxDd, (peak - p.cumulativePnlPct) / peak);
  }
  return Math.min(1, Math.max(0, Number(maxDd.toFixed(4))));
}

const ZERO_WEIGHTS: Record<Chain, number> = {
  ethereum: 0, base: 0, arbitrum: 0, polygon: 0, unichain: 0, linea: 0,
  optimism: 0, bsc: 1, avalanche: 0, scroll: 0, xrpl: 0, solana: 0, tron: 0, stellar: 0,
};

export function mapBinanceRow(row: BinanceRow, period: string, window: Window): BinanceBscWallet | null {
  const address = typeof row.address === "string" ? row.address.trim().toLowerCase() : "";
  if (!EVM_RE.test(address)) return null;
  const roi = num(row.realizedPnlPercent);
  const trades = num(row.totalTxCnt) ?? 0;
  const volume = num(row.totalVolume) ?? 0;
  if (roi === null || roi <= 0 || trades < MIN_TRADES) return null;
  const winRate = Math.min(1, Math.max(0, num(row.winRate) ?? 0));
  const curve = curveFromDaily(row.dailyPNL);
  const dd = drawdownFromCurve(curve);
  const label = typeof row.addressLabel === "string" && row.addressLabel ? row.addressLabel : null;
  const score: WalletScore = {
    wallet: address,
    window,
    roi: Number(roi.toFixed(4)),
    maxDrawdown: dd,
    riskAdjRoi: dd > 0 ? Number((roi / dd).toFixed(4)) : Number(roi.toFixed(4)),
    winRate: Number(winRate.toFixed(4)),
    avgWinnerGain: 0,
    percentile: 0,
    tradeCount: Math.floor(trades),
    volumeUsd: Number(volume.toFixed(2)),
  };
  // dailyPNL is in USD while the chart renders cumulativePnlPct as a percentage, so no curve is published (chart hides < 2 points).
  const enrichment: WalletEnrichment = {
    address,
    activity: [{ chain: "bsc", txCount: Math.floor(trades) }],
    swapActivity: [],
    totalTxCount: Math.floor(trades),
    recentTransferCount: 0,
    dexSwapCount: Math.floor(trades),
    live: false,
    swapErrors: [],
  };
  return {
    address,
    chainsActive: ["bsc"],
    scores: { "30d": { ...score, window: "30d" }, "90d": { ...score, window: "90d" }, "180d": { ...score, window: "180d" } },
    equityCurve: { "30d": [], "90d": [], "180d": [] },
    strategy: {
      wallet: address,
      archetype: "BSC top trader (Binance Web3 leaderboard)",
      holdAvgDays: 0,
      mcapPreference: "BSC DEX pairs",
      chainWeights: { ...ZERO_WEIGHTS },
      entryPatterns: [
        `Ranked by realized PnL on the Binance Web3 on-chain leaderboard (${period})`,
        "Stats are Binance Web3 realized-PnL figures, not Alpha Mirror indexer scores",
      ],
      confidenceScore: 0.5,
      riskScore: 0.5,
    },
    enrichment,
    discoverySource: BINANCE_BSC_SOURCE,
    binanceStats: { period, realizedPnlUsd: num(row.realizedPnl), label },
    binanceLeaderboardScore: scoreBinanceLeaderboardRow(row),
  };
}


/**
 * Deterministic version of the official `binance-leaderboard` 6-dimension score
 * (references/scoring.md: winrate 25, stability 20, drawdown 20, tags 15, pnl 10,
 * follow_friendly 10). The upstream stability/drawdown ranges are guidance, so those
 * two use fixed formulas documented here. No AI overlay is applied.
 */
export function scoreBinanceLeaderboardRow(row: BinanceRow): {
  total: number;
  rating: "excellent" | "good" | "average" | "poor";
  dimensions: { winRate: number; stability: number; drawdown: number; tags: number; pnl: number; followFriendly: number };
} {
  let wr = num(row.winRate) ?? 0;
  if (wr > 1) wr = wr / 100;
  const winRate = wr >= 0.7 ? 25 : wr >= 0.6 ? 20 : wr >= 0.5 ? 15 : wr >= 0.4 ? 8 : 0;

  const daily = Array.isArray(row.dailyPNL)
    ? row.dailyPNL.map((d) => num((d as { realizedPnl?: unknown })?.realizedPnl)).filter((v): v is number => v !== null)
    : [];
  let stability = 0;
  if (daily.length) {
    const positive = daily.filter((v) => v > 0);
    stability = (positive.length / daily.length) * 20;
    const posSum = positive.reduce((s, v) => s + v, 0);
    const maxDay = positive.length ? Math.max(...positive) : 0;
    if (posSum > 0 && maxDay / posSum > 0.5) stability *= 1 - (maxDay / posSum - 0.5);
    stability = Math.max(0, Math.min(20, stability));
  }

  const td = (row.tokenDistribution ?? {}) as Record<string, unknown>;
  const gt = num(td.gt500Cnt) ?? 0;
  const mid = num(td.between0And500Cnt) ?? 0;
  const small = num(td.between0AndNegative50Cnt) ?? 0;
  const heavy = num(td.ltNegative50Cnt) ?? 0;
  const tokens = gt + mid + small + heavy;
  let drawdown = 10;
  if (tokens > 0) {
    const profitShare = (gt + mid) / tokens;
    const heavyShare = heavy / tokens;
    drawdown = profitShare * 20 - heavyShare * 20;
    if (heavyShare > 0.3) drawdown -= 4;
    drawdown = Math.max(0, Math.min(20, drawdown));
  }

  const tagNames: string[] = [];
  if (Array.isArray(row.tags)) for (const x of row.tags) if (typeof x === "string") tagNames.push(x);
  if (Array.isArray(row.genericAddressTagList))
    for (const x of row.genericAddressTagList) {
      const n = (x as { tagName?: unknown })?.tagName;
      if (typeof n === "string") tagNames.push(n);
    }
  const lower = tagNames.map((s) => s.toLowerCase());
  const tags = lower.some((s) => s.includes("smart money")) ? 15 : lower.some((s) => s === "kol") ? 10 : lower.some((s) => s === "mpc") ? 5 : 0;

  const pnlUsd = num(row.realizedPnl);
  const pnl = pnlUsd === null || pnlUsd < 0 ? 0 : pnlUsd >= 100_000 ? 10 : pnlUsd >= 10_000 ? 7 : pnlUsd >= 1_000 ? 4 : 2;

  const avgBuy = num(row.avgBuyVolume);
  const followFriendly =
    avgBuy === null ? 2 : avgBuy >= 5_000 && avgBuy <= 50_000 ? 10 : avgBuy >= 1_000 && avgBuy < 5_000 ? 7 : avgBuy > 50_000 && avgBuy <= 100_000 ? 5 : avgBuy > 100_000 ? 3 : 2;

  const dims = {
    winRate,
    stability: Number(stability.toFixed(1)),
    drawdown: Number(drawdown.toFixed(1)),
    tags,
    pnl,
    followFriendly,
  };
  const total = Number((winRate + stability + drawdown + tags + pnl + followFriendly).toFixed(1));
  const rating = total >= 80 ? "excellent" : total >= 65 ? "good" : total >= 50 ? "average" : "poor";
  return { total, rating, dimensions: dims };
}

function periodFor(window: Window): "30d" | "90d" {
  return window === "30d" ? "30d" : "90d";
}

export async function getBinanceBscWallets(
  window: Window,
  ctx: { kv?: KvBinding | null; waitUntil?: (p: Promise<void>) => void; fetchImpl?: typeof fetch; now?: number } = {},
): Promise<BinanceBscWallet[]> {
  try {
    const entry = await loadEntry(ctx.kv, { fetchImpl: ctx.fetchImpl, now: ctx.now, waitUntil: ctx.waitUntil });
    if (!entry) return [];
    const period = periodFor(window);
    const rows = entry.periods[period] ?? entry.periods["30d"] ?? entry.periods["7d"] ?? [];
    const usedPeriod = entry.periods[period] ? period : entry.periods["30d"] ? "30d" : "7d";
    const out: BinanceBscWallet[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const w = mapBinanceRow(row, usedPeriod, window);
      if (!w || seen.has(w.address)) continue;
      seen.add(w.address);
      out.push(w);
      if (out.length >= MAX_WALLETS) break;
    }
    return out.sort((a, b) => b.binanceLeaderboardScore.total - a.binanceLeaderboardScore.total);
  } catch {
    return [];
  }
}

/** Adds Binance Web3 BSC wallets that are not already on the leaderboard. Never throws. */
export async function withBinanceBscWallets(
  data: LeaderboardResponse,
  ctx: { kv?: KvBinding | null; waitUntil?: (p: Promise<void>) => void; fetchImpl?: typeof fetch; now?: number } = {},
): Promise<LeaderboardResponse & { binanceBsc?: { source: string; added: number } }> {
  try {
    const extra = await getBinanceBscWallets(data.window, ctx);
    const have = new Set(data.wallets.map((w) => w.address.toLowerCase()));
    const added = extra.filter((w) => !have.has(w.address));
    if (added.length === 0) return { ...data, binanceBsc: { source: BINANCE_BSC_SOURCE, added: 0 } };
    return {
      ...data,
      pipeline: [...data.pipeline, `bsc:${BINANCE_BSC_SOURCE}`],
      wallets: [...data.wallets, ...added],
      binanceBsc: { source: BINANCE_BSC_SOURCE, added: added.length },
    };
  } catch {
    return data;
  }
}

/** Wallet-page fallback for a Binance-discovered BSC wallet that the indexer has not stored. */
export async function findBinanceBscWallet(
  address: string,
  ctx: { kv?: KvBinding | null; waitUntil?: (p: Promise<void>) => void; fetchImpl?: typeof fetch } = {},
): Promise<BinanceBscWallet | undefined> {
  const lower = address.toLowerCase();
  if (!EVM_RE.test(lower)) return undefined;
  for (const w of ["30d", "90d"] as Window[]) {
    const hit = (await getBinanceBscWallets(w, ctx)).find((x) => x.address === lower);
    if (hit) return hit;
  }
  return undefined;
}

export function resetBinanceBscMemoryCache() {
  memory = null;
}

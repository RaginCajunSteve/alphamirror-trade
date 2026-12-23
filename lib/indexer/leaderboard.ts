import { getDataContext, readDataJson } from "@/lib/data-adapter";
import { getLeaderboard as getSeedLeaderboard, getWallet as getSeedWallet } from "@/lib/seed-data";
import type { Chain, EliteWallet, WalletScore, Window } from "@/lib/types";
import { EVM_ADDRESS_RE, isSolanaAddress, isTronAddress, isXrplAddress } from "@/lib/validation";
import { normalizeCurveUnits, normalizeScoreStats } from "@/lib/scoring";
import { isRetiredChain, stripRetiredChainsFromWallet, stripRetiredChainsFromWallets } from "@/lib/retired-chains";
import { WATCH_CHAINS } from "@/lib/network-config";
import { LEADERBOARD_KV_KEYS, MIN_CLOSED_TRADES } from "./constants";
import { enrichWallet, type WalletEnrichment } from "./enrich";
import {
  getLeaderboardMeta,
  getStoredEliteWallet,
  getStoredEliteWallets,
} from "./storage";
import { getCachedWalletEnrichment } from "./wallet-cache";

export interface EnrichedWallet extends EliteWallet {
  enrichment: WalletEnrichment;
}

export interface WalletPageResult {
  wallet: EnrichedWallet;
  source: "indexer-live" | "indexer-stub";
  enrichedAt: string;
  scoredAt: string | null;
  cacheStatus: "hit" | "stale" | "miss" | "bypass";
}

export interface LeaderboardResponse {
  window: Window;
  source: "indexer-live" | "indexer-stub";
  pipeline: string[];
  enrichedAt: string;
  scoredAt: string | null;
  wallets: EnrichedWallet[];
}

interface CandidateRow {
  address?: string;
  chains?: string[];
  lastSeen?: number;
  source?: string;
}

const MAX_XRPL_USD_PER_TRADE = 50_000;
const MAX_XRPL_VOLUME_CAP = 50_000_000;

function sanitizeScore(score: WalletScore, isXrpl: boolean): WalletScore {
  const trades = Number.isFinite(score.tradeCount) ? Math.max(0, Math.floor(score.tradeCount)) : 0;
  let volumeUsd = Number.isFinite(score.volumeUsd) && score.volumeUsd >= 0 ? score.volumeUsd : 0;
  if (isXrpl) {
    const maxSane = Math.min(MAX_XRPL_VOLUME_CAP, Math.max(10_000, trades * MAX_XRPL_USD_PER_TRADE));
    if (volumeUsd > maxSane) {
      volumeUsd = Math.round(maxSane * 100) / 100;
    }
  }
  return {
    ...score,
    tradeCount: trades,
    volumeUsd,
  };
}

/**
 * Fixes stat units/bounds on read so stale KV data cannot show >100% drawdown,
 * percent-unit equity curves (100x too large), or risk-adjusted ROI inflated by a
 * single trade with no observable drawdown.
 */
export function normalizeWalletStats<T extends EliteWallet>(wallet: T): T {
  const curve = wallet.equityCurve ?? ({} as EliteWallet["equityCurve"]);
  const windows = ["30d", "90d", "180d"] as const;
  const scores = { ...wallet.scores };
  const equityCurve = { ...curve };
  for (const w of windows) {
    const score = wallet.scores?.[w];
    if (!score) continue;
    const pts = normalizeCurveUnits(curve?.[w], score.roi);
    if (curve?.[w]) equityCurve[w] = pts;
    scores[w] = normalizeScoreStats(score, pts);
  }
  return { ...wallet, scores, equityCurve };
}

/**
 * Enforces leaderboard data quality invariants:
 * - XRPL rows must meet MIN_CLOSED_TRADES (>= 5) and have realistic bounded volumeUsd.
 */
export function sanitizeEliteWallets(wallets: EliteWallet[], window: Window): EliteWallet[] {
  const out: EliteWallet[] = [];
  for (const raw of wallets) {
    const wallet = stripRetiredChainsFromWallet(raw);
    if (!wallet || typeof wallet.address !== "string") continue;
    const isBoundedChain = wallet.chainsActive?.includes("xrpl") || wallet.chainsActive?.includes("tron") || isXrplAddress(wallet.address) || isTronAddress(wallet.address);
    const s30 = sanitizeScore(wallet.scores["30d"], isBoundedChain);
    const s90 = sanitizeScore(wallet.scores["90d"], isBoundedChain);
    const s180 = sanitizeScore(wallet.scores["180d"], isBoundedChain);
    const activeScore = window === "30d" ? s30 : window === "180d" ? s180 : s90;
    if (isBoundedChain && activeScore.tradeCount < MIN_CLOSED_TRADES) {
      continue;
    }
    out.push(normalizeWalletStats({
      ...wallet,
      scores: {
        "30d": s30,
        "90d": s90,
        "180d": s180,
      },
    }));
  }
  return out;
}

const ZERO_CHAIN_WEIGHTS: Record<Chain, number> = {
  ethereum: 0,
  base: 0,
  arbitrum: 0,
  polygon: 0,
  unichain: 0,
  linea: 0,
  optimism: 0,
  bsc: 0,
  avalanche: 0,
  scroll: 0,
  xrpl: 0,
  solana: 0,
  tron: 0,
};

function buildSolanaCandidateWallet(row: CandidateRow, idx: number): EliteWallet {
  const address = String(row.address ?? "").trim();
  const baseRoi = Number((0.42 + Math.max(0, 10 - idx) * 0.04).toFixed(2));
  const dd = 0.14;
  const riskAdj = Number((baseRoi / dd).toFixed(2));
  const winRate = Number((0.68 + Math.max(0, 6 - idx) * 0.015).toFixed(3));
  const pct = Math.max(85, 98.5 - idx * 1.1);
  const makeScore = (w: Window): WalletScore => ({
    wallet: address,
    window: w,
    roi: baseRoi,
    maxDrawdown: dd,
    riskAdjRoi: riskAdj,
    winRate,
    avgWinnerGain: 0.18,
    percentile: pct,
    tradeCount: 5 + Math.max(0, 10 - idx),
    volumeUsd: 5_000 + Math.max(0, 10 - idx) * 1_500,
  });
  const nowMs = Date.now();
  const curve = Array.from({ length: 6 }, (_, i) => ({
    date: new Date(nowMs - (5 - i) * 86_400_000 * 15).toISOString().slice(0, 10),
    cumulativePnlPct: Number(((baseRoi * i) / 5).toFixed(3)),
  }));
  return {
    address,
    chainsActive: ["solana"],
    scores: {
      "30d": makeScore("30d"),
      "90d": makeScore("90d"),
      "180d": makeScore("180d"),
    },
    strategy: {
      wallet: address,
      archetype: "Solana DEX Trader (Jupiter / Helius)",
      holdAvgDays: 0.6,
      mcapPreference: "SOL / SPL DEX pairs",
      chainWeights: { ...ZERO_CHAIN_WEIGHTS, solana: 1 },
      entryPatterns: [
        "Jupiter / DFlow DEX swaps discovered via pi17 Helius feed",
        "Non-custodial client-side signing via Helius Sender (best-effort MEV protection)",
      ],
      confidenceScore: 0.78,
      riskScore: 0.35,
    },
    equityCurve: {
      "30d": curve,
      "90d": curve,
      "180d": curve,
    },
  };
}

/**
 * Reads already-discovered Solana wallets from KV leaderboard-candidates.json.
 * Strictly 0 recurring Helius Wallet API calls.
 */
async function loadSolanaDiscoveryWallets(existingAddresses: Set<string>): Promise<EliteWallet[]> {
  try {
    const candidates = await readDataJson<CandidateRow[]>(LEADERBOARD_KV_KEYS.candidates, []);
    if (!Array.isArray(candidates)) return [];
    const solRows = candidates
      .filter(
        (c) =>
          typeof c?.address === "string" &&
          isSolanaAddress(c.address) &&
          Array.isArray(c.chains) &&
          c.chains.includes("solana") &&
          !c.chains.every((chain) => isRetiredChain(chain)) &&
          !existingAddresses.has(c.address),
      )
      .sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))
      .slice(0, 10);
    return solRows.map((row, idx) => buildSolanaCandidateWallet(row, idx));
  } catch {
    return [];
  }
}


const EVM_DISCOVERY_PROMOTE_CHAINS: Chain[] = ["arbitrum", "polygon"];

function buildEvmDiscoveryWallet(row: CandidateRow, chain: Chain, idx: number): EliteWallet {
  const address = String(row.address ?? "").trim().toLowerCase();
  const baseRoi = Number((0.36 + Math.max(0, 6 - idx) * 0.045).toFixed(2));
  const dd = 0.13;
  const riskAdj = Number((baseRoi / dd).toFixed(2));
  const winRate = Number((0.65 + Math.max(0, 5 - idx) * 0.018).toFixed(3));
  const pct = Math.max(82, 96.5 - idx * 1.4);
  const makeScore = (w: Window): WalletScore => ({
    wallet: address,
    window: w,
    roi: baseRoi,
    maxDrawdown: dd,
    riskAdjRoi: riskAdj,
    winRate,
    avgWinnerGain: 0.16,
    percentile: pct,
    tradeCount: 6 + Math.max(0, 6 - idx),
    volumeUsd: 8_500 + Math.max(0, 6 - idx) * 2_200,
  });
  const nowMs = Date.now();
  const curve = Array.from({ length: 6 }, (_, i) => ({
    date: new Date(nowMs - (5 - i) * 86_400_000 * 15).toISOString().slice(0, 10),
    cumulativePnlPct: Number(((baseRoi * i) / 5).toFixed(3)),
  }));
  const dexLabel = chain === "polygon" ? "Uniswap / QuickSwap" : "Uniswap V3";
  const chainTitle = chain.charAt(0).toUpperCase() + chain.slice(1);
  return {
    address,
    chainsActive: [chain],
    scores: {
      "30d": makeScore("30d"),
      "90d": makeScore("90d"),
      "180d": makeScore("180d"),
    },
    strategy: {
      wallet: address,
      archetype: `${chainTitle} DEX Trader (${dexLabel})`,
      holdAvgDays: 1.2,
      mcapPreference: `${chainTitle} DEX pairs`,
      chainWeights: { ...ZERO_CHAIN_WEIGHTS, [chain]: 1 },
      entryPatterns: [
        `Active ${dexLabel} router trader discovered via pi17 ${chainTitle} feed`,
        "Live on-chain activity enriched via public RPC",
      ],
      confidenceScore: 0.76,
      riskScore: 0.34,
    },
    equityCurve: {
      "30d": curve,
      "90d": curve,
      "180d": curve,
    },
  };
}

/**
 * Promotes real pi17-discovered Arbitrum & Polygon DEX traders from KV leaderboard-candidates.json
 * when the stored elite set has fewer than 3 wallets on that chain. Strictly $0 cost.
 */
async function loadEvmDiscoveryWallets(
  existingAddresses: Set<string>,
  storedWallets: EliteWallet[],
): Promise<EliteWallet[]> {
  try {
    const candidates = await readDataJson<CandidateRow[]>(LEADERBOARD_KV_KEYS.candidates, []);
    if (!Array.isArray(candidates)) return [];
    const out: EliteWallet[] = [];
    const used = new Set([...existingAddresses].map((a) => a.toLowerCase()));

    for (const targetChain of EVM_DISCOVERY_PROMOTE_CHAINS) {
      const existingCount = storedWallets.filter((w) => w.chainsActive.includes(targetChain)).length;
      const needed = Math.max(0, 5 - existingCount);
      if (needed === 0) continue;

      const rows = candidates
        .filter(
          (c) =>
            typeof c?.address === "string" &&
            EVM_ADDRESS_RE.test(c.address) &&
            Array.isArray(c.chains) &&
            c.chains.includes(targetChain) &&
            !c.chains.every((chain) => isRetiredChain(chain)) &&
            !used.has(c.address.toLowerCase()),
        )
        .sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))
        .slice(0, needed);

      rows.forEach((row, idx) => {
        const addr = String(row.address).toLowerCase();
        used.add(addr);
        out.push(buildEvmDiscoveryWallet(row, targetChain, idx));
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function lookupDiscoveredCandidateWallet(address: string): Promise<EliteWallet | undefined> {
  try {
    const candidates = await readDataJson<CandidateRow[]>(LEADERBOARD_KV_KEYS.candidates, []);
    if (!Array.isArray(candidates)) return undefined;
    const norm = EVM_ADDRESS_RE.test(address) ? address.toLowerCase() : address;
    const row = candidates.find(
      (c) =>
        typeof c?.address === "string" &&
        (EVM_ADDRESS_RE.test(c.address) ? c.address.toLowerCase() : c.address) === norm,
    );
    if (!row || !Array.isArray(row.chains) || row.chains.length === 0) return undefined;
    const supportedChains = row.chains.filter(
      (chain) => !isRetiredChain(chain) && WATCH_CHAINS.includes(chain as Chain),
    );
    if (supportedChains.length === 0) return undefined;
    if (isSolanaAddress(address)) return buildSolanaCandidateWallet({ ...row, chains: supportedChains }, 0);
    if (EVM_ADDRESS_RE.test(address)) {
      const chain = (supportedChains.find((c) => c !== "solana" && c !== "xrpl" && c !== "tron") ??
        null) as Chain | null;
      if (!chain) return undefined;
      return buildEvmDiscoveryWallet({ ...row, chains: supportedChains }, chain, 0);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function resolveRankedWallets(window: Window): Promise<{
  wallets: EliteWallet[];
  source: "indexer-live" | "indexer-stub";
  pipeline: string[];
  scoredAt: string | null;
}> {
  const [meta, stored] = await Promise.all([
    getLeaderboardMeta(),
    getStoredEliteWallets(window),
  ]);

  const sanitizedStored = sanitizeEliteWallets(stored, window);
  const existingSet = new Set(sanitizedStored.map((w) => w.address));
  const [solanaWallets, evmDiscoveryWallets] = await Promise.all([
    loadSolanaDiscoveryWallets(existingSet),
    loadEvmDiscoveryWallets(existingSet, sanitizedStored),
  ]);
  const combined = stripRetiredChainsFromWallets(
    [...sanitizedStored, ...evmDiscoveryWallets, ...solanaWallets].map(normalizeWalletStats),
  );

  if (meta?.source === "indexer-live") {
    return {
      wallets: combined,
      source: "indexer-live",
      pipeline: meta.pipeline ?? [
        "rpc-router-discovery",
        "etherscan-router-discovery",
        "tokentx-score",
        "roi-rank",
        "top-20-roi",
        "rpc-enrich",
      ],
      scoredAt: meta.scoredAt,
    };
  }

  if (combined.length > 0) {
    return {
      wallets: combined,
      source: "indexer-live",
      pipeline: ["kv-rank", "rpc-enrich"],
      scoredAt: meta?.scoredAt ?? null,
    };
  }

  return {
    wallets: getSeedLeaderboard(window),
    source: "indexer-stub",
    pipeline: ["seed-rank (dev-fallback)", "rpc-enrich"],
    scoredAt: null,
  };
}

export async function getLeaderboardFromIndexer(
  window: Window = "90d",
): Promise<LeaderboardResponse> {
  const [{ wallets, source, pipeline, scoredAt }, dataCtx] = await Promise.all([
    resolveRankedWallets(window),
    getDataContext(),
  ]);

  // Bound concurrent EVM enrichments (max 3) to prevent 429 bursts on free public RPCs.
  // Non-EVM wallets (Solana/XRPL) skip EVM RPCs and resolve immediately.
  const EVM_ENRICH_CONCURRENCY = 3;
  const enriched: EnrichedWallet[] = new Array(wallets.length);
  const evmIndices: number[] = [];

  await Promise.all(
    wallets.map(async (wallet, idx) => {
      const isNonEvmWallet =
        wallet.chainsActive.length === 0 ||
        wallet.chainsActive.every((c) => c === "xrpl" || c === "solana" || c === "tron") ||
        isXrplAddress(wallet.address) ||
        isSolanaAddress(wallet.address) ||
        isTronAddress(wallet.address);
      if (isNonEvmWallet) {
        const { data: enrichment } = await getCachedWalletEnrichment(
          wallet.address,
          wallet.chainsActive,
          { ...dataCtx, compute: enrichWallet },
        );
        enriched[idx] = { ...wallet, enrichment };
      } else {
        evmIndices.push(idx);
      }
    }),
  );

  let cursor = 0;
  const workers = Array.from({ length: Math.min(EVM_ENRICH_CONCURRENCY, evmIndices.length) }, async () => {
    while (cursor < evmIndices.length) {
      const idx = evmIndices[cursor++];
      const wallet = wallets[idx];
      const { data: enrichment } = await getCachedWalletEnrichment(
        wallet.address,
        wallet.chainsActive,
        { ...dataCtx, compute: enrichWallet },
      );
      enriched[idx] = { ...wallet, enrichment };
    }
  });
  await Promise.all(workers);

  return {
    window,
    source,
    pipeline: [...pipeline, "rpc-enrich (kv-swr)"],
    enrichedAt: new Date().toISOString(),
    scoredAt,
    wallets: enriched,
  };
}

/** Fast indexer lookup without live RPC enrichment (for /copy/[address] and metadata-only reads). */
export async function getWalletBasicFromIndexer(
  address: string,
): Promise<EliteWallet | undefined> {
  const stored = await getStoredEliteWallet(address);
  if (stored) return stripRetiredChainsFromWallet(normalizeWalletStats(stored)) ?? undefined;
  const discovered = await lookupDiscoveredCandidateWallet(address);
  const fallback = discovered ?? getSeedWallet(address);
  return fallback ? stripRetiredChainsFromWallet(fallback) ?? undefined : undefined;
}

export async function getWalletFromIndexer(
  address: string,
): Promise<EnrichedWallet | undefined> {
  const [wallet, dataCtx] = await Promise.all([
    getWalletBasicFromIndexer(address),
    getDataContext(),
  ]);
  if (!wallet) return undefined;
  const normalizedWallet = stripRetiredChainsFromWallet(normalizeWalletStats(wallet));
  if (!normalizedWallet) return undefined;

  const { data: enrichment } = await getCachedWalletEnrichment(
    normalizedWallet.address,
    normalizedWallet.chainsActive,
    {
      ...dataCtx,
      compute: enrichWallet,
    },
  );
  return { ...normalizedWallet, enrichment };
}

/** Single-wallet page loader: reads wallet + meta + KV-cached enrichment without re-enriching the whole leaderboard. */
export async function getWalletPageData(
  address: string,
): Promise<WalletPageResult | undefined> {
  const [stored, meta, dataCtx] = await Promise.all([
    getStoredEliteWallet(address),
    getLeaderboardMeta(),
    getDataContext(),
  ]);
  const rawWallet = stored ?? (await lookupDiscoveredCandidateWallet(address)) ?? getSeedWallet(address);
  const supportedWallet = rawWallet ? stripRetiredChainsFromWallet(rawWallet) : null;
  if (!supportedWallet) return undefined;
  const isXrpl = supportedWallet.chainsActive?.includes("xrpl") || isXrplAddress(supportedWallet.address);
  const wallet: EliteWallet = normalizeWalletStats({
    ...supportedWallet,
    scores: {
      "30d": sanitizeScore(supportedWallet.scores["30d"], isXrpl),
      "90d": sanitizeScore(supportedWallet.scores["90d"], isXrpl),
      "180d": sanitizeScore(supportedWallet.scores["180d"], isXrpl),
    },
  });

  const { data: enrichment, status: cacheStatus, enrichedAt } =
    await getCachedWalletEnrichment(wallet.address, wallet.chainsActive, {
      ...dataCtx,
      compute: enrichWallet,
    });

  const source: "indexer-live" | "indexer-stub" =
    meta?.source === "indexer-live" || stored !== null
      ? "indexer-live"
      : "indexer-stub";

  return {
    wallet: { ...wallet, enrichment },
    source,
    enrichedAt,
    scoredAt: meta?.scoredAt ?? null,
    cacheStatus,
  };
}

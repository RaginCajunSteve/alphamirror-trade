import { getDataContext } from "@/lib/data-adapter";
import { getLeaderboard as getSeedLeaderboard, getWallet as getSeedWallet } from "@/lib/seed-data";
import type { EliteWallet, Window } from "@/lib/types";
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

  if (meta?.source === "indexer-live") {
    return {
      wallets: stored,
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

  if (stored.length > 0) {
    return {
      wallets: stored,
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

  const enriched = await Promise.all(
    wallets.map(async (wallet) => {
      const { data: enrichment } = await getCachedWalletEnrichment(
        wallet.address,
        wallet.chainsActive,
        {
          ...dataCtx,
          compute: enrichWallet,
        },
      );
      return { ...wallet, enrichment };
    }),
  );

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
  return stored ?? getSeedWallet(address);
}

export async function getWalletFromIndexer(
  address: string,
): Promise<EnrichedWallet | undefined> {
  const [wallet, dataCtx] = await Promise.all([
    getWalletBasicFromIndexer(address),
    getDataContext(),
  ]);
  if (!wallet) return undefined;

  const { data: enrichment } = await getCachedWalletEnrichment(
    wallet.address,
    wallet.chainsActive,
    {
      ...dataCtx,
      compute: enrichWallet,
    },
  );
  return { ...wallet, enrichment };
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
  const wallet = stored ?? getSeedWallet(address);
  if (!wallet) return undefined;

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

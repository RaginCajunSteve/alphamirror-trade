import type { Chain } from "./types";

export type LeaderboardChainFilter = "all" | Chain;

export const LEADERBOARD_CHAIN_FILTERS: Array<{ key: LeaderboardChainFilter; label: string }> = [
  { key: "all", label: "All chains" },
  { key: "solana", label: "Solana" },
  { key: "tron", label: "TRON" },
  { key: "xrpl", label: "XRPL" },
  { key: "stellar", label: "Stellar" },
  { key: "base", label: "Base" },
  { key: "ethereum", label: "Ethereum" },
  { key: "arbitrum", label: "Arbitrum" },
  { key: "polygon", label: "Polygon" },
  { key: "optimism", label: "Optimism" },
  { key: "bsc", label: "BSC" },
  { key: "avalanche", label: "Avalanche" },
  { key: "unichain", label: "Unichain" },
  { key: "linea", label: "Linea" },
  { key: "scroll", label: "Scroll" },
];

export function countWalletsByChain(
  wallets: Array<{ chainsActive: readonly Chain[] }>,
): Map<Chain, number> {
  const counts = new Map<Chain, number>();
  for (const wallet of wallets) {
    for (const chain of wallet.chainsActive) {
      counts.set(chain, (counts.get(chain) ?? 0) + 1);
    }
  }
  return counts;
}

/** Always list every supported chain chip so desktop and mobile stay aligned, including 0-count chains. */
export function leaderboardChainFilters(): Array<{ key: LeaderboardChainFilter; label: string }> {
  return LEADERBOARD_CHAIN_FILTERS;
}

export function filterLeaderboardWallets<T extends { chainsActive: readonly Chain[] }>(
  wallets: T[],
  chainFilter: LeaderboardChainFilter,
): T[] {
  if (chainFilter === "all") return wallets;
  return wallets.filter((wallet) => wallet.chainsActive.includes(chainFilter));
}

export function parseLeaderboardChainParam(raw: string | null | undefined): LeaderboardChainFilter {
  const value = raw?.toLowerCase() ?? "all";
  if (value === "blast") return "all";
  return LEADERBOARD_CHAIN_FILTERS.find((filter) => filter.key === value)?.key ?? "all";
}

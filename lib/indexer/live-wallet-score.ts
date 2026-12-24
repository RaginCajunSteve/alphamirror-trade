import type { Chain, EliteWallet, WalletScore, Window } from "@/lib/types";
import { alchemyTransfersBaseUrl, alchemyPaginateAssetTransfers, mergeAlchemyTransfers } from "./shared/alchemy-transfers.mjs";
import { getIndexerEnv } from "./rpc-client";
import { scoreWalletAllWindows } from "../../workers/indexer/score-wallet.mjs";
import { inferStrategy } from "../../workers/indexer/strategy.mjs";

const ZERO_CHAIN_WEIGHTS: Record<Chain, number> = {
  ethereum: 0, base: 0, arbitrum: 0, polygon: 0, unichain: 0, linea: 0,
  optimism: 0, bsc: 0, avalanche: 0, scroll: 0, xrpl: 0, solana: 0, tron: 0, stellar: 0,
};

function emptyScore(address: string, window: Window): WalletScore {
  return {
    wallet: address,
    window,
    roi: 0,
    maxDrawdown: 0,
    riskAdjRoi: 0,
    winRate: 0,
    avgWinnerGain: 0,
    percentile: 0,
    tradeCount: 0,
    volumeUsd: 0,
  };
}

export async function scoreEvmWalletFromTransfers(
  address: string,
  chains: Chain[],
): Promise<EliteWallet | null> {
  const env = await getIndexerEnv();
  const transfers = [];
  for (const chain of chains.slice(0, 4)) {
    const baseUrl = alchemyTransfersBaseUrl(chain, env);
    if (!baseUrl) continue;
    const common = {
      fromBlock: "0x0",
      toBlock: "latest",
      category: ["erc20"],
      order: "desc",
      withMetadata: true,
      excludeZeroValue: true,
    };
    try {
      const [outbound, inbound] = await Promise.all([
        alchemyPaginateAssetTransfers(baseUrl, { ...common, fromAddress: address }, { limit: 80, maxPages: 1, pageSize: 80, timeoutMs: 8_000, chainKey: chain, env }),
        alchemyPaginateAssetTransfers(baseUrl, { ...common, toAddress: address }, { limit: 80, maxPages: 1, pageSize: 80, timeoutMs: 8_000, chainKey: chain, env }),
      ]);
      transfers.push(...mergeAlchemyTransfers([...outbound.transfers, ...inbound.transfers], chain, 80));
    } catch {
      // Keep scoring other chains if one Transfers call fails.
    }
  }
  if (!transfers.length) return null;

  const scored = scoreWalletAllWindows(address, transfers);
  const strategy = inferStrategy(address, scored.chainsActive.length ? scored.chainsActive : chains, transfers, scored.closedTrades90d);
  return {
    address: address.toLowerCase(),
    chainsActive: (scored.chainsActive.length ? scored.chainsActive : chains) as Chain[],
    scores: scored.scores as EliteWallet["scores"],
    strategy: strategy as EliteWallet["strategy"],
    equityCurve: scored.equityCurve as EliteWallet["equityCurve"],
  };
}

export function unscoredWallet(address: string, chains: Chain[], archetype: string): EliteWallet {
  const scores = {
    "30d": emptyScore(address, "30d"),
    "90d": emptyScore(address, "90d"),
    "180d": emptyScore(address, "180d"),
  };
  const curve = { "30d": [], "90d": [], "180d": [] };
  return {
    address,
    chainsActive: chains,
    scores,
    strategy: {
      wallet: address,
      archetype,
      holdAvgDays: 0,
      mcapPreference: "Observed transfers only",
      chainWeights: { ...ZERO_CHAIN_WEIGHTS, [chains[0] ?? "ethereum"]: 1 } as Record<Chain, number>,
      entryPatterns: ["Scores are computed from observed transfer activity"],
      confidenceScore: 0,
      riskScore: 0,
    },
    equityCurve: curve,
  };
}

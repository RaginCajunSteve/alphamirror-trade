import type { Chain } from "@/lib/types";
import { isSolanaAddress, isXrplAddress } from "@/lib/validation";
import { raceJsonRpc } from "./fast-rpc";
import { detectRecentSwapActivity, type SwapActivity } from "./swaps";
import { getIndexerEnv } from "./rpc-client";

const RPC_TIMEOUT_MS = 4_000;
const ENRICH_MAX_MS = 6_500;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("rpc timeout")), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

function isNonEvm(address: string, chain?: Chain): boolean {
  return (
    chain === "xrpl" ||
    chain === "solana" ||
    isXrplAddress(address) ||
    isSolanaAddress(address)
  );
}

export interface OnChainActivity {
  chain: Chain;
  txCount: number | null;
  error?: string;
}

export interface WalletEnrichment {
  address: string;
  activity: OnChainActivity[];
  swapActivity: SwapActivity[];
  totalTxCount: number;
  recentTransferCount: number;
  dexSwapCount: number;
  live: boolean;
  swapErrors: string[];
}

function emptyEnrichment(address: string, chains: Chain[], reason: string): WalletEnrichment {
  const nonEvmWallet = isNonEvm(address);
  return {
    address,
    activity: chains.map((chain) => ({
      chain,
      txCount: null,
      error: isNonEvm(address, chain) ? undefined : reason,
    })),
    swapActivity: chains.map((chain) => ({
      chain,
      recentTransfers: null,
      dexSwaps: null,
      blocksScanned: 0,
      error: isNonEvm(address, chain) ? undefined : reason,
    })),
    totalTxCount: 0,
    recentTransferCount: 0,
    dexSwapCount: 0,
    live: nonEvmWallet || chains.includes("xrpl") || chains.includes("solana"),
    swapErrors: chains
      .filter((c) => !isNonEvm(address, c))
      .map((c) => `${c}: ${reason}`),
  };
}

async function computeEnrichment(
  address: string,
  chains: Chain[],
): Promise<WalletEnrichment> {
  if (chains.length === 0 || chains.every((c) => isNonEvm(address, c))) {
    return {
      address,
      activity: chains.map((chain) => ({ chain, txCount: null })),
      swapActivity: chains.map((chain) => ({
        chain,
        recentTransfers: null,
        dexSwaps: null,
        blocksScanned: 0,
      })),
      totalTxCount: 0,
      recentTransferCount: 0,
      dexSwapCount: 0,
      live: isNonEvm(address) || chains.includes("xrpl") || chains.includes("solana"),
      swapErrors: [],
    };
  }

  const env = await getIndexerEnv();

  const [activity, swapActivity] = await Promise.all([
    Promise.all(
      chains.map(async (chain): Promise<OnChainActivity> => {
        if (isNonEvm(address, chain)) {
          return { chain, txCount: null };
        }
        try {
          const hexCount = await raceJsonRpc<string>(
            chain,
            "eth_getTransactionCount",
            [address, "latest"],
            env,
            RPC_TIMEOUT_MS,
          );
          return { chain, txCount: Number(BigInt(hexCount)) };
        } catch (err) {
          return {
            chain,
            txCount: null,
            error: err instanceof Error ? err.message : "rpc error",
          };
        }
      }),
    ),
    detectRecentSwapActivity(address, chains, env),
  ]);

  const totalTxCount = activity.reduce((sum, a) => sum + (a.txCount ?? 0), 0);
  const recentTransferCount = swapActivity.reduce(
    (sum, s) => sum + (s.recentTransfers ?? 0),
    0,
  );
  const dexSwapCount = swapActivity.reduce(
    (sum, s) => sum + (s.dexSwaps ?? 0),
    0,
  );
  const swapErrors = swapActivity
    .filter((s) => s.error)
    .map((s) => `${s.chain}: ${s.error}`);
  const live =
    chains.includes("xrpl") ||
    chains.includes("solana") ||
    activity.some((a) => a.txCount !== null) ||
    swapActivity.some((s) => s.recentTransfers !== null || s.dexSwaps !== null);

  return {
    address,
    activity,
    swapActivity,
    totalTxCount,
    recentTransferCount,
    dexSwapCount,
    live,
    swapErrors,
  };
}

export async function enrichWallet(
  address: string,
  chains: Chain[],
): Promise<WalletEnrichment> {
  if (process.env.NEXT_PHASE === "phase-production-build") {
    return {
      address,
      activity: chains.map((chain) => ({ chain, txCount: null })),
      swapActivity: chains.map((chain) => ({
        chain,
        recentTransfers: null,
        dexSwaps: null,
        blocksScanned: 0,
      })),
      totalTxCount: 0,
      recentTransferCount: 0,
      dexSwapCount: 0,
      live: false,
      swapErrors: [],
    };
  }
  try {
    return await withTimeout(computeEnrichment(address, chains), ENRICH_MAX_MS);
  } catch {
    return emptyEnrichment(address, chains, "enrichment timeout");
  }
}

import type { Address } from "viem";
import type { Chain } from "@/lib/types";
import { isXrplAddress } from "@/lib/validation";
import { detectRecentSwapActivity, type SwapActivity } from "./swaps";
import { getIndexerEnv, getRpcClient } from "./rpc-client";

const RPC_TIMEOUT_MS = 2_500;
const ENRICH_MAX_MS = 3_000;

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
  return {
    address,
    activity: chains.map((chain) => ({
      chain,
      txCount: null,
      error: chain === "xrpl" || isXrplAddress(address) ? undefined : reason,
    })),
    swapActivity: chains.map((chain) => ({
      chain,
      recentTransfers: null,
      dexSwaps: null,
      blocksScanned: 0,
      error: chain === "xrpl" || isXrplAddress(address) ? undefined : reason,
    })),
    totalTxCount: 0,
    recentTransferCount: 0,
    dexSwapCount: 0,
    live: chains.includes("xrpl") || isXrplAddress(address),
    swapErrors: chains
      .filter((c) => c !== "xrpl" && !isXrplAddress(address))
      .map((c) => `${c}: ${reason}`),
  };
}

async function computeEnrichment(
  address: string,
  chains: Chain[],
): Promise<WalletEnrichment> {
  if (chains.length === 0 || (chains.every((c) => c === "xrpl") || isXrplAddress(address))) {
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
      live: chains.includes("xrpl") || isXrplAddress(address),
      swapErrors: [],
    };
  }

  const env = await getIndexerEnv();

  const [activity, swapActivity] = await Promise.all([
    Promise.all(
      chains.map(async (chain): Promise<OnChainActivity> => {
        if (chain === "xrpl" || isXrplAddress(address)) {
          return { chain, txCount: null };
        }
        const client = getRpcClient(chain, env, RPC_TIMEOUT_MS);
        if (!client) {
          return { chain, txCount: null, error: "unsupported chain" };
        }
        try {
          const count = await withTimeout(
            client.getTransactionCount({ address: address as Address }),
            RPC_TIMEOUT_MS,
          );
          return { chain, txCount: Number(count) };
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
  try {
    return await withTimeout(computeEnrichment(address, chains), ENRICH_MAX_MS);
  } catch {
    return emptyEnrichment(address, chains, "enrichment timeout");
  }
}

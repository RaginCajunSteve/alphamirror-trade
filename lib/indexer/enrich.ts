import type { Chain } from "@/lib/types";
import { isRetiredChain } from "@/lib/retired-chains";
import { isSolanaAddress, isTronAddress, isXrplAddress, isStellarAddress } from "@/lib/validation";
import {
  batchJsonRpc,
  getCachedBlockNumber,
  padAddressTopic,
  toHexBlock,
  type RawRpcLog,
} from "./fast-rpc";
import type { SwapActivity } from "./swaps";
import { getIndexerEnv } from "./rpc-client";

const ENRICH_MAX_MS = 12_000;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const UNISWAP_V3_SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

/**
 * PAYG Alchemy eth_getLogs succeeded at 200 blocks. Public RPC fallbacks retry a
 * shorter window if a provider still rejects the larger range.
 */
const LOOKBACK_BLOCKS: Record<Chain, bigint> = {
  ethereum: BigInt(200),
  base: BigInt(200),
  arbitrum: BigInt(200),
  polygon: BigInt(200),
  unichain: BigInt(200),
  linea: BigInt(200),
  optimism: BigInt(200),
  bsc: BigInt(200),
  avalanche: BigInt(200),
  scroll: BigInt(200),
  xrpl: BigInt(0),
  solana: BigInt(0),
  tron: BigInt(0),
  stellar: BigInt(0),
};
const FALLBACK_LOOKBACK_BLOCKS = BigInt(45);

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
    chain === "tron" ||
    chain === "stellar" ||
    isXrplAddress(address) ||
    isSolanaAddress(address) ||
    isTronAddress(address) || isStellarAddress(address)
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
    live: nonEvmWallet || chains.includes("xrpl") || chains.includes("solana") || chains.includes("tron") || chains.includes("stellar"),
    swapErrors: chains
      .filter((c) => !isNonEvm(address, c))
      .map((c) => `${c}: ${reason}`),
  };
}

function dedupeLogs(logs: RawRpcLog[]): RawRpcLog[] {
  const seen = new Set<string>();
  return logs.filter((log) => {
    if (!log.transactionHash) return false;
    const key = `${log.transactionHash}:${log.logIndex ?? 0}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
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
      live: isNonEvm(address) || chains.includes("xrpl") || chains.includes("solana") || chains.includes("tron") || chains.includes("stellar"),
      swapErrors: [],
    };
  }

  const env = await getIndexerEnv();
  const padded = padAddressTopic(address);

  const perChain = await Promise.all(
    chains.map(async (chain) => {
      if (isNonEvm(address, chain)) {
        return {
          act: { chain, txCount: null } as OnChainActivity,
          swap: { chain, recentTransfers: null, dexSwaps: null, blocksScanned: 0 } as SwapActivity,
        };
      }
      try {
        const latest = await getCachedBlockNumber(chain, env, 2_500);
        // Step back 2 blocks so load-balanced RPC nodes never reject toBlock > head
        const toBlock = latest > BigInt(2) ? latest - BigInt(2) : latest;
        const lookback = LOOKBACK_BLOCKS[chain] ?? BigInt(45);
        const fromBlock = toBlock > lookback ? toBlock - lookback : BigInt(0);
        const fromHex = toHexBlock(fromBlock);
        const toHex = toHexBlock(toBlock);

        // Single 3-call JSON-RPC batch per (wallet, chain): fits dRPC 3-call limit,
        // 1rpc.io 50-block limit, and Avalanche 100-block total-batch limit.
        const [txRes, transferRes, swapRecipientRes] = await batchJsonRpc(
          chain,
          [
            { method: "eth_getTransactionCount", params: [address, "latest"] },
            { method: "eth_getLogs", params: [{ fromBlock: fromHex, toBlock: toHex, topics: [TRANSFER_TOPIC, padded] }] },
            { method: "eth_getLogs", params: [{ fromBlock: fromHex, toBlock: toHex, topics: [UNISWAP_V3_SWAP_TOPIC, null, padded] }] },
          ],
          env,
          6_000,
        );

        const txCount = typeof txRes?.result === "string" ? Number(BigInt(txRes.result)) : null;
        const transfers = Array.isArray(transferRes?.result) ? (transferRes.result as RawRpcLog[]) : null;
        const swapsRec = Array.isArray(swapRecipientRes?.result) ? (swapRecipientRes.result as RawRpcLog[]) : null;
        const dexSwaps = swapsRec ? dedupeLogs(swapsRec).length : null;
        const swapErr = !transfers && swapsRec === null
          ? (transferRes?.error || swapRecipientRes?.error || "getLogs failed")
          : undefined;

        return {
          act: { chain, txCount, error: txCount === null ? txRes?.error : undefined } as OnChainActivity,
          swap: {
            chain,
            recentTransfers: transfers ? transfers.length : null,
            dexSwaps,
            blocksScanned: Number(toBlock - fromBlock),
            error: swapErr,
          } as SwapActivity,
        };
      } catch (err) {
        try {
          const latest = await getCachedBlockNumber(chain, env, 2_500);
          const toBlock = latest > BigInt(2) ? latest - BigInt(2) : latest;
          const fromBlock = toBlock > FALLBACK_LOOKBACK_BLOCKS ? toBlock - FALLBACK_LOOKBACK_BLOCKS : BigInt(0);
          const [txRes, transferRes, swapRecipientRes] = await batchJsonRpc(
            chain,
            [
              { method: "eth_getTransactionCount", params: [address, "latest"] },
              { method: "eth_getLogs", params: [{ fromBlock: toHexBlock(fromBlock), toBlock: toHexBlock(toBlock), topics: [TRANSFER_TOPIC, padded] }] },
              { method: "eth_getLogs", params: [{ fromBlock: toHexBlock(fromBlock), toBlock: toHexBlock(toBlock), topics: [UNISWAP_V3_SWAP_TOPIC, null, padded] }] },
            ],
            env,
            4_500,
          );
          const txCount = typeof txRes?.result === "string" ? Number(BigInt(txRes.result)) : null;
          const transfers = Array.isArray(transferRes?.result) ? (transferRes.result as RawRpcLog[]) : null;
          const swapsRec = Array.isArray(swapRecipientRes?.result) ? (swapRecipientRes.result as RawRpcLog[]) : null;
          return {
            act: { chain, txCount, error: txCount === null ? txRes?.error : undefined } as OnChainActivity,
            swap: {
              chain,
              recentTransfers: transfers ? transfers.length : null,
              dexSwaps: swapsRec ? dedupeLogs(swapsRec).length : null,
              blocksScanned: Number(toBlock - fromBlock),
              error: !transfers && swapsRec === null ? (transferRes?.error || swapRecipientRes?.error || "getLogs failed") : undefined,
            } as SwapActivity,
          };
        } catch (retryErr) {
          const msg = retryErr instanceof Error ? retryErr.message : (err instanceof Error ? err.message : "rpc error");
          return {
            act: { chain, txCount: null, error: msg } as OnChainActivity,
            swap: { chain, recentTransfers: null, dexSwaps: null, blocksScanned: 0, error: msg } as SwapActivity,
          };
        }
      }
    }),
  );

  const activity = perChain.map((p) => p.act);
  const swapActivity = perChain.map((p) => p.swap);
  const totalTxCount = activity.reduce((sum, a) => sum + (a.txCount ?? 0), 0);
  const recentTransferCount = swapActivity.reduce((sum, s) => sum + (s.recentTransfers ?? 0), 0);
  const dexSwapCount = swapActivity.reduce((sum, s) => sum + (s.dexSwaps ?? 0), 0);
  const swapErrors = swapActivity.filter((s) => s.error).map((s) => `${s.chain}: ${s.error}`);
  const live =
    chains.includes("xrpl") ||
    chains.includes("solana") ||
    chains.includes("tron") || chains.includes("stellar") ||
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
  chains = chains.filter((chain) => !isRetiredChain(chain));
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

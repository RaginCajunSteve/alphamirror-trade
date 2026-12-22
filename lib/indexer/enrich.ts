import type { Chain } from "@/lib/types";
import { isSolanaAddress, isXrplAddress } from "@/lib/validation";
import {
  batchJsonRpc,
  getCachedBlockNumber,
  padAddressTopic,
  toHexBlock,
  type RawRpcLog,
} from "./fast-rpc";
import type { SwapActivity } from "./swaps";
import { getIndexerEnv } from "./rpc-client";

const ENRICH_MAX_MS = 6_000;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const UNISWAP_V3_SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

const LOOKBACK_BLOCKS: Record<Chain, bigint> = {
  ethereum: BigInt(500),
  base: BigInt(500),
  arbitrum: BigInt(1_500),
  polygon: BigInt(500),
  unichain: BigInt(500),
  linea: BigInt(500),
  blast: BigInt(500),
  optimism: BigInt(500),
  bsc: BigInt(500),
  avalanche: BigInt(500),
  scroll: BigInt(500),
  xrpl: BigInt(0),
  solana: BigInt(0),
};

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
      live: isNonEvm(address) || chains.includes("xrpl") || chains.includes("solana"),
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
        const lookback = LOOKBACK_BLOCKS[chain] ?? BigInt(500);
        const fromBlock = latest > lookback ? latest - lookback : BigInt(0);
        const fromHex = toHexBlock(fromBlock);
        const toHex = toHexBlock(latest);

        // Single batched JSON-RPC HTTP request per (wallet, chain): 1 subrequest!
        const [txRes, transferRes, swapRecipientRes, swapSenderRes] = await batchJsonRpc(
          chain,
          [
            { method: "eth_getTransactionCount", params: [address, "latest"] },
            { method: "eth_getLogs", params: [{ fromBlock: fromHex, toBlock: toHex, topics: [TRANSFER_TOPIC, padded] }] },
            { method: "eth_getLogs", params: [{ fromBlock: fromHex, toBlock: toHex, topics: [UNISWAP_V3_SWAP_TOPIC, null, padded] }] },
            { method: "eth_getLogs", params: [{ fromBlock: fromHex, toBlock: toHex, topics: [UNISWAP_V3_SWAP_TOPIC, padded] }] },
          ],
          env,
          4_000,
        );

        const txCount = typeof txRes?.result === "string" ? Number(BigInt(txRes.result)) : null;
        const transfers = Array.isArray(transferRes?.result) ? (transferRes.result as RawRpcLog[]) : null;
        const swapsRec = Array.isArray(swapRecipientRes?.result) ? (swapRecipientRes.result as RawRpcLog[]) : [];
        const swapsSend = Array.isArray(swapSenderRes?.result) ? (swapSenderRes.result as RawRpcLog[]) : [];
        const swapsOk = Array.isArray(swapRecipientRes?.result) || Array.isArray(swapSenderRes?.result);
        const dexSwaps = swapsOk ? dedupeLogs([...swapsRec, ...swapsSend]).length : null;
        const swapErr = !transfers && !swapsOk
          ? (transferRes?.error || swapRecipientRes?.error || "getLogs failed")
          : undefined;

        return {
          act: { chain, txCount, error: txCount === null ? txRes?.error : undefined } as OnChainActivity,
          swap: {
            chain,
            recentTransfers: transfers ? transfers.length : null,
            dexSwaps,
            blocksScanned: Number(latest - fromBlock),
            error: swapErr,
          } as SwapActivity,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "rpc error";
        return {
          act: { chain, txCount: null, error: msg } as OnChainActivity,
          swap: { chain, recentTransfers: null, dexSwaps: null, blocksScanned: 0, error: msg } as SwapActivity,
        };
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

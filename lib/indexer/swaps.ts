import type { Chain } from "@/lib/types";
import { isSolanaAddress, isTronAddress, isXrplAddress } from "@/lib/validation";
import { fastGetLogs, padAddressTopic, raceJsonRpc } from "./fast-rpc";
import type { RpcEnv } from "./rpc-client";
import { detectUniswapV3Swaps } from "./uniswap-swaps";

const RPC_TIMEOUT_MS = 4_000;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** Recent window sized for fast per-request public-RPC enrichment. */
const LOOKBACK_BLOCKS: Record<Chain, bigint> = {
  ethereum: BigInt(1_000),
  base: BigInt(1_000),
  arbitrum: BigInt(2_000),
  polygon: BigInt(1_000),
  unichain: BigInt(1_000),
  linea: BigInt(1_000),
  blast: BigInt(1_000),
  optimism: BigInt(1_000),
  bsc: BigInt(1_000),
  avalanche: BigInt(1_000),
  scroll: BigInt(1_000),
  xrpl: BigInt(0),
  solana: BigInt(0),
  tron: BigInt(0),
};

export interface SwapActivity {
  chain: Chain;
  recentTransfers: number | null;
  dexSwaps: number | null;
  blocksScanned: number;
  error?: string;
}

export async function detectRecentSwapActivity(
  address: string,
  chains: Chain[],
  env: RpcEnv = {},
): Promise<SwapActivity[]> {
  const [transfers, dex] = await Promise.all([
    Promise.all(
      chains.map(async (chain): Promise<SwapActivity> => {
        if (chain === "xrpl" || chain === "solana" || chain === "tron" || isXrplAddress(address) || isSolanaAddress(address) || isTronAddress(address)) {
          return {
            chain,
            recentTransfers: null,
            dexSwaps: null,
            blocksScanned: 0,
          };
        }

        try {
          const hexBlock = await raceJsonRpc<string>(chain, "eth_blockNumber", [], env, RPC_TIMEOUT_MS);
          const latest = BigInt(hexBlock);
          const lookback = LOOKBACK_BLOCKS[chain] ?? BigInt(1_000);
          const fromBlock = latest > lookback ? latest - lookback : BigInt(0);

          const { logs, blocksScanned } = await fastGetLogs(
            chain,
            [TRANSFER_TOPIC, padAddressTopic(address)],
            fromBlock,
            latest,
            env,
            RPC_TIMEOUT_MS,
          );

          return {
            chain,
            recentTransfers: logs.length,
            dexSwaps: null,
            blocksScanned,
          };
        } catch (err) {
          return {
            chain,
            recentTransfers: null,
            dexSwaps: null,
            blocksScanned: 0,
            error: err instanceof Error ? err.message : "rpc error",
          };
        }
      }),
    ),
    detectUniswapV3Swaps(address, chains, env),
  ]);

  return transfers.map((t) => {
    const d = dex.find((x) => x.chain === t.chain);
    return {
      ...t,
      dexSwaps: d?.dexSwaps ?? null,
      blocksScanned: Math.max(t.blocksScanned, d?.blocksScanned ?? 0),
      error: t.error ?? d?.error,
    };
  });
}

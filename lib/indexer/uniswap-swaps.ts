import type { Chain } from "@/lib/types";
import { isSolanaAddress, isTronAddress, isXrplAddress, isStellarAddress } from "@/lib/validation";
import { fastGetLogs, padAddressTopic, raceJsonRpc, type RawRpcLog } from "./fast-rpc";
import type { RpcEnv } from "./rpc-client";

const RPC_TIMEOUT_MS = 4_000;
const UNISWAP_V3_SWAP_TOPIC = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";

/** Recent window sized for PAYG Alchemy getLogs, with public-RPC fallback in fastGetLogs. */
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

export interface DexSwapActivity {
  chain: Chain;
  dexSwaps: number | null;
  blocksScanned: number;
  error?: string;
}

export async function detectUniswapV3Swaps(
  address: string,
  chains: Chain[],
  env: RpcEnv = {},
): Promise<DexSwapActivity[]> {
  return Promise.all(
    chains.map(async (chain): Promise<DexSwapActivity> => {
      if (chain === "xrpl" || chain === "solana" || chain === "tron" || chain === "stellar" || isXrplAddress(address) || isSolanaAddress(address) || isTronAddress(address) || isStellarAddress(address)) {
        return { chain, dexSwaps: null, blocksScanned: 0 };
      }

      try {
        const hexBlock = await raceJsonRpc<string>(chain, "eth_blockNumber", [], env, RPC_TIMEOUT_MS);
        const latest = BigInt(hexBlock);
        const lookback = LOOKBACK_BLOCKS[chain] ?? BigInt(1_000);
        const fromBlock = latest > lookback ? latest - lookback : BigInt(0);
        const padded = padAddressTopic(address);

        const [asSender, asRecipient] = await Promise.all([
          fastGetLogs(chain, [UNISWAP_V3_SWAP_TOPIC, padded], fromBlock, latest, env, RPC_TIMEOUT_MS),
          fastGetLogs(chain, [UNISWAP_V3_SWAP_TOPIC, null, padded], fromBlock, latest, env, RPC_TIMEOUT_MS),
        ]);

        const logs = dedupeLogs([...asSender.logs, ...asRecipient.logs]);

        return {
          chain,
          dexSwaps: logs.length,
          blocksScanned: Math.max(asSender.blocksScanned, asRecipient.blocksScanned),
        };
      } catch (err) {
        return {
          chain,
          dexSwaps: null,
          blocksScanned: 0,
          error: err instanceof Error ? err.message : "rpc error",
        };
      }
    }),
  );
}

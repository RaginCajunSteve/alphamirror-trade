import type { Chain } from "@/lib/types";
import { createRpcClientFactory, DEPRIORITIZED_HOSTS } from "./shared/rpc-client-core.mjs";

const DEFAULT_RPC: Record<Chain, string[]> = {
  ethereum: ["https://ethereum.publicnode.com"],
  base: ["https://base.drpc.org", "https://mainnet.base.org"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
  polygon: ["https://polygon-bor-rpc.publicnode.com"],
  unichain: ["https://mainnet.unichain.org"],
  linea: ["https://rpc.linea.build"],
  optimism: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"],
  bsc: ["https://bsc-dataseed.binance.org", "https://bsc-rpc.publicnode.com"],
  avalanche: ["https://api.avax.network/ext/bc/C/rpc", "https://avalanche-c-chain-rpc.publicnode.com"],
  scroll: ["https://rpc.scroll.io", "https://scroll-rpc.publicnode.com"],
  xrpl: [],
  solana: [],
  tron: [],
  stellar: [],
};

export type RpcEnv = Record<string, string | undefined>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RpcClient = any;

const rpc = createRpcClientFactory({
  defaultRpc: DEFAULT_RPC,
  deprioritizedHosts: [...DEPRIORITIZED_HOSTS, "rpc.ankr.com"],
  defaultTimeoutMs: 8_000,
  cacheKeyIncludesTimeout: true,
  fallbackOverrideNull: false,
});

export const rpcUrlsFor: (chainKey: Chain, env?: RpcEnv) => string[] = rpc.rpcUrlsFor;
export const getRpcClient: (
  chainKey: Chain,
  env?: RpcEnv,
  timeoutMs?: number,
) => RpcClient | null = rpc.getRpcClient;
export const clearRpcClientCache = rpc.clearRpcClientCache;

export async function getIndexerEnv(): Promise<RpcEnv> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { env } = await getCloudflareContext({ async: true });
    return env as RpcEnv;
  } catch {
    return {
      RPC_URL_ETHEREUM: process.env.RPC_URL_ETHEREUM,
      RPC_URL_BASE: process.env.RPC_URL_BASE ?? process.env.RPC_URL,
      RPC_URL_ARBITRUM: process.env.RPC_URL_ARBITRUM,
      RPC_URL_POLYGON: process.env.RPC_URL_POLYGON,
      RPC_URL_UNICHAIN: process.env.RPC_URL_UNICHAIN,
      RPC_URL_LINEA: process.env.RPC_URL_LINEA,
      RPC_URL_OPTIMISM: process.env.RPC_URL_OPTIMISM,
      RPC_URL_BSC: process.env.RPC_URL_BSC,
      RPC_URL_AVALANCHE: process.env.RPC_URL_AVALANCHE,
      RPC_URL_SCROLL: process.env.RPC_URL_SCROLL,
      RPC_URL: process.env.RPC_URL,
      ALCHEMY_API_KEY: process.env.ALCHEMY_API_KEY,
      HELIUS_API_KEY: process.env.HELIUS_API_KEY,
      RPC_URL_SOLANA: process.env.RPC_URL_SOLANA,
      CHAINSTACK_SOLANA_RPC_URL: process.env.CHAINSTACK_SOLANA_RPC_URL,
    };
  }
}

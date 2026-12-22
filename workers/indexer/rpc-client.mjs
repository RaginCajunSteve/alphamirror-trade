import { createRpcClientFactory, DEPRIORITIZED_HOSTS } from "../../lib/indexer/shared/rpc-client-core.mjs";

const DEFAULT_RPC = {
  ethereum: [
    "https://ethereum.publicnode.com",
    "https://rpc.ankr.com/eth",
  ],
  base: [
    "https://base-rpc.publicnode.com",
    "https://base.drpc.org",
    "https://mainnet.base.org",
  ],
  arbitrum: [
    "https://arbitrum.llamarpc.com",
    "https://arb1.arbitrum.io/rpc",
    "https://arbitrum.publicnode.com",
  ],
  polygon: [
    "https://polygon-rpc.com",
    "https://polygon.llamarpc.com",
    "https://polygon-bor-rpc.publicnode.com",
  ],
  unichain: [
    "https://mainnet.unichain.org",
    "https://unichain.drpc.org",
  ],
  linea: [
    "https://rpc.linea.build",
    "https://linea.drpc.org",
  ],
  blast: [
    "https://rpc.blast.io",
    "https://blast.drpc.org",
  ],
  optimism: [
    "https://mainnet.optimism.io",
    "https://optimism.llamarpc.com",
    "https://optimism-rpc.publicnode.com",
  ],
  bsc: [
    "https://bsc-dataseed.binance.org",
    "https://bsc-rpc.publicnode.com",
    "https://rpc.ankr.com/bsc",
  ],
  avalanche: [
    "https://api.avax.network/ext/bc/C/rpc",
    "https://avalanche-c-chain-rpc.publicnode.com",
  ],
  scroll: [
    "https://rpc.scroll.io",
    "https://scroll-rpc.publicnode.com",
  ],
};

export const { rpcUrlsFor, getRpcClient, clearRpcClientCache } = createRpcClientFactory({
  defaultRpc: DEFAULT_RPC,
  deprioritizedHosts: DEPRIORITIZED_HOSTS,
  defaultTimeoutMs: 12_000,
  cacheKeyIncludesTimeout: false,
  fallbackOverrideNull: true,
});

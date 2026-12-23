import { createRpcClientFactory, DEPRIORITIZED_HOSTS } from "../../lib/indexer/shared/rpc-client-core.mjs";

const DEFAULT_RPC = {
  ethereum: [
    "https://ethereum.publicnode.com",
  ],
  base: [
    "https://base-rpc.publicnode.com",
    "https://base.drpc.org",
    "https://mainnet.base.org",
  ],
  arbitrum: [
    "https://arb1.arbitrum.io/rpc",
    "https://arbitrum-one-rpc.publicnode.com",
    "https://arbitrum.publicnode.com",
  ],
  polygon: [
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
  optimism: [
    "https://mainnet.optimism.io",
    "https://optimism-rpc.publicnode.com",
  ],
  bsc: [
    "https://bsc-dataseed.binance.org",
    "https://bsc-rpc.publicnode.com",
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

/**
 * Chain + network config for the keeper pipeline worker.
 * Watch chains: all 10 EVM mainnets (alpha wallet activity); XRPL / Stellar / TRON are
 * polled separately by workers/watcher-multichain.mjs.
 * Execution chain: Base Sepolia (testnet) or Base mainnet — where MirrorRouter lives.
 */

import {
  arbitrum,
  avalanche,
  base,
  baseSepolia,
  bsc,
  linea,
  mainnet,
  optimism,
  polygon,
  scroll,
  unichain,
} from "viem/chains";
import { EVM_WATCH_CHAIN_KEYS } from "./watcher-multichain.mjs";
import { alchemyRpcUrl, uniqueRpcUrls } from "../lib/indexer/shared/rpc-endpoints.mjs";

export const WATCH_CHAIN_KEYS = [...EVM_WATCH_CHAIN_KEYS];

export const WATCH_VIEM_CHAINS = {
  ethereum: mainnet,
  base: base,
  arbitrum: arbitrum,
  optimism: optimism,
  polygon: polygon,
  unichain: unichain,
  linea: linea,
  bsc: bsc,
  avalanche: avalanche,
  scroll: scroll,
};

const DEFAULT_WATCH_RPC = {
  ethereum: ["https://ethereum.publicnode.com"],
  base: ["https://mainnet.base.org"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
  optimism: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"],
  polygon: ["https://polygon-bor-rpc.publicnode.com", "https://polygon.drpc.org"],
  unichain: ["https://mainnet.unichain.org", "https://unichain-rpc.publicnode.com"],
  linea: ["https://rpc.linea.build", "https://linea-rpc.publicnode.com"],
  bsc: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.bnbchain.org"],
  avalanche: ["https://api.avax.network/ext/bc/C/rpc", "https://avalanche-c-chain-rpc.publicnode.com"],
  scroll: ["https://rpc.scroll.io", "https://scroll-rpc.publicnode.com"],
};

export function getNetworkMode(env) {
  return env.NETWORK_MODE === "mainnet" ? "mainnet" : "testnet";
}

export function watchRpcUrls(chainKey, env) {
  const envKey = `RPC_URL_${chainKey.toUpperCase()}`;
  const override = env[envKey];
  return uniqueRpcUrls([
    alchemyRpcUrl(chainKey, env),
    override,
    ...(DEFAULT_WATCH_RPC[chainKey] ?? []),
  ]);
}

export function executionViemChain(env) {
  return getNetworkMode(env) === "mainnet" ? base : baseSepolia;
}

export function executionRpcUrls(env) {
  const url =
    env.RPC_URL_EXECUTION ??
    (getNetworkMode(env) === "mainnet"
      ? "https://mainnet.base.org"
      : "https://sepolia.base.org");
  if (getNetworkMode(env) !== "mainnet") return [url];
  return uniqueRpcUrls([alchemyRpcUrl("base", env), url, "https://mainnet.base.org"]);
}

export {
  canExecuteLiveOnChain,
  executionRouterAddress,
  executionRpcUrlsFor,
  executionViemChainFor,
  LIVE_EXECUTION_CHAIN_KEYS,
} from "./execution-config.mjs";
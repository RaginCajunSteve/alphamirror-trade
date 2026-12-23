/**
 * Chain + network config for the keeper pipeline worker.
 * Watch chains: Ethereum / Base / Arbitrum mainnet (alpha wallet activity).
 * Execution chain: Base Sepolia (testnet) or Base mainnet — where MirrorRouter lives.
 */

import { arbitrum, base, baseSepolia, mainnet, optimism } from "viem/chains";
import { alchemyRpcUrl, uniqueRpcUrls } from "../lib/indexer/shared/rpc-endpoints.mjs";

export const WATCH_CHAIN_KEYS = ["ethereum", "base", "arbitrum", "optimism"];

export const WATCH_VIEM_CHAINS = {
  ethereum: mainnet,
  base: base,
  arbitrum: arbitrum,
  optimism: optimism,
};

const DEFAULT_WATCH_RPC = {
  ethereum: ["https://ethereum.publicnode.com"],
  base: ["https://mainnet.base.org"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum-one-rpc.publicnode.com"],
  optimism: ["https://mainnet.optimism.io", "https://optimism-rpc.publicnode.com"],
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
    ...(DEFAULT_WATCH_RPC[chainKey] ?? DEFAULT_WATCH_RPC.base),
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
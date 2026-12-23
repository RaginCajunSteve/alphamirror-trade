/**
 * Live execution chains — keeper worker mirror of lib/execution-config.ts
 */
import { arbitrum, base, optimism } from "viem/chains";
import { executionRpcUrls } from "../lib/indexer/shared/rpc-endpoints.mjs";

export const LIVE_EXECUTION_CHAIN_KEYS = ["base", "arbitrum", "optimism"];

const CHAIN_META = {
  base: {
    viemChain: base,
    routerVar: "NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS",
    rpcVar: "RPC_URL_EXECUTION",
    defaultRpc: "https://mainnet.base.org",
  },
  arbitrum: {
    viemChain: arbitrum,
    routerVar: "NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM",
    rpcVar: "RPC_URL_ARBITRUM_EXECUTION",
    defaultRpc: "https://arb1.arbitrum.io/rpc",
  },
  optimism: {
    viemChain: optimism,
    routerVar: "NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM",
    rpcVar: "RPC_URL_OPTIMISM_EXECUTION",
    defaultRpc: "https://mainnet.optimism.io",
  },
};

function usableRouterAddress(addr) {
  const trimmed = addr?.trim();
  if (!trimmed || trimmed === "0x0000000000000000000000000000000000000000") {
    return undefined;
  }
  return trimmed;
}

export function optimismMirrorRouterV2Address(env) {
  return usableRouterAddress(env.NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2);
}

export function executionRouterAddress(chainKey, env) {
  const meta = CHAIN_META[chainKey];
  if (!meta) return undefined;
  if (chainKey === "optimism") {
    return optimismMirrorRouterV2Address(env) ?? usableRouterAddress(env[meta.routerVar]);
  }
  if (chainKey === "base") {
    return baseMirrorRouterV2Address(env) ?? usableRouterAddress(env[meta.routerVar]);
  }
  if (chainKey === "arbitrum") {
    return arbitrumMirrorRouterV2Address(env) ?? usableRouterAddress(env[meta.routerVar]);
  }
  return usableRouterAddress(env[meta.routerVar]);
}

/** Base MirrorRouter deployed at NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS: event-only (3,084 bytes). */
export const BASE_EVENT_ONLY_ROUTER = "0x1e282104732827dcf63bfc958a778f5116330fcc";

export function baseMirrorRouterV2Address(env) {
  const v2 = usableRouterAddress(env.NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2);
  if (!v2 || v2.toLowerCase() === BASE_EVENT_ONLY_ROUTER) return undefined;
  return v2;
}

/** "base-swap" only when a swap-capable Base router is configured; the legacy Base router is event-only. */
export function baseRouterCapability(env) {
  if (baseMirrorRouterV2Address(env)) return "base-swap";
  if (usableRouterAddress(env.NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS)) return "event-only";
  return "none";
}

/**
 * Swap-capable Arbitrum One MirrorRouterV2, set only once deployed, verified, and configured.
 * Unset today, so Arbitrum stays on the legacy NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM router.
 */
export function arbitrumMirrorRouterV2Address(env) {
  return usableRouterAddress(env.NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2);
}

/** "swap-v2" only when NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2 is configured; otherwise event-only/none. */
export function arbitrumRouterCapability(env) {
  if (arbitrumMirrorRouterV2Address(env)) return "swap-v2";
  if (usableRouterAddress(env.NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM)) return "event-only";
  return "none";
}

export function optimismRouterCapability(env) {
  if (optimismMirrorRouterV2Address(env)) return "swap-v2";
  if (usableRouterAddress(env.NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM)) return "event-only";
  return "none";
}

export function executionRpcUrlsFor(chainKey, env) {
  const meta = CHAIN_META[chainKey];
  if (!meta) return [];
  const configured = env[meta.rpcVar] ?? env[`RPC_URL_${chainKey.toUpperCase()}`];
  return executionRpcUrls(chainKey, env, configured, meta.defaultRpc);
}

export function executionViemChainFor(chainKey) {
  return CHAIN_META[chainKey]?.viemChain;
}

export function canExecuteLiveOnChain(entryChain, mirrorMode, env) {
  if (mirrorMode !== "live") return false;
  if (!LIVE_EXECUTION_CHAIN_KEYS.includes(entryChain)) return false;
  return Boolean(executionRouterAddress(entryChain, env));
}
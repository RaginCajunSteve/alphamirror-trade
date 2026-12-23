import { arbitrum, base, optimism } from "viem/chains";
import type { Chain as ViemChain } from "viem/chains";
import type { Chain } from "./types";

export const LIVE_EXECUTION_CHAINS: Chain[] = ["base", "arbitrum", "optimism"];

export interface ExecutionChainConfig {
  chainKey: Chain;
  viemChain: ViemChain;
  usdcAddress: `0x${string}`;
  /** Public env var holding the MirrorRouter address for this chain. */
  routerEnvKey: string;
  label: string;
}

const BASE_MAINNET: ExecutionChainConfig = {
  chainKey: "base",
  viemChain: base,
  usdcAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  routerEnvKey: "NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS",
  label: "Base mainnet",
};

const ARBITRUM_MAINNET: ExecutionChainConfig = {
  chainKey: "arbitrum",
  viemChain: arbitrum,
  usdcAddress: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
  routerEnvKey: "NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM",
  label: "Arbitrum One",
};

const OPTIMISM_MAINNET: ExecutionChainConfig = {
  chainKey: "optimism",
  viemChain: optimism,
  usdcAddress: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  routerEnvKey: "NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM",
  label: "Optimism",
};

/**
 * Static process.env reads — Next.js only inlines NEXT_PUBLIC_* when accessed
 * literally (not via process.env[dynamicKey]). Required for client components.
 */
const ROUTER_BY_ENV_KEY: Record<string, `0x${string}` | undefined> = {
  NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS: process.env
    .NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS as `0x${string}` | undefined,
  NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM: process.env
    .NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM as `0x${string}` | undefined,
  NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM: process.env
    .NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM as `0x${string}` | undefined,
  NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2: process.env
    .NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2 as `0x${string}` | undefined,
  NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2: process.env
    .NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2 as `0x${string}` | undefined,
  NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2: process.env
    .NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2 as `0x${string}` | undefined,
};

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

function usableRouterAddress(addr: string | undefined): `0x${string}` | undefined {
  if (!addr || addr === ZERO_ADDRESS) return undefined;
  return addr as `0x${string}`;
}

/** Event-only Optimism MirrorRouter currently deployed on OP Mainnet. */
export function getLegacyOptimismRouterAddress(): `0x${string}` | undefined {
  return usableRouterAddress(ROUTER_BY_ENV_KEY.NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM);
}

/**
 * Swap-capable MirrorRouterV2 on OP Mainnet. Unset until the owner deploys it.
 * Live config must not point at an address that has no code.
 */
export function getOptimismMirrorRouterV2Address(): `0x${string}` | undefined {
  return usableRouterAddress(ROUTER_BY_ENV_KEY.NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2);
}

/**
 * Base MirrorRouter currently deployed at NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS.
 * 3,084-byte event-only contract: no swap function, no supportsSwapExecution().
 */
export const BASE_EVENT_ONLY_ROUTER = "0x1e282104732827dcf63bfc958a778f5116330fcc";

/**
 * Swap-capable Base router, set only once one is deployed and configured.
 * The legacy event-only address is never treated as swap-capable.
 */
export function getBaseMirrorRouterV2Address(): `0x${string}` | undefined {
  const v2 = usableRouterAddress(ROUTER_BY_ENV_KEY.NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2);
  if (!v2 || v2.toLowerCase() === BASE_EVENT_ONLY_ROUTER) return undefined;
  return v2;
}

/**
 * Swap-capable Arbitrum One MirrorRouterV2, set only once it is deployed,
 * verified on-chain, and configured. Unset today.
 */
export function getArbitrumMirrorRouterV2Address(): `0x${string}` | undefined {
  return usableRouterAddress(ROUTER_BY_ENV_KEY.NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2);
}

export type MirrorRouterCapability = "event-only" | "swap-v2" | "base-swap" | "none";

export function getMirrorRouterCapability(chainKey: Chain): MirrorRouterCapability {
  if (chainKey === "optimism") {
    if (getOptimismMirrorRouterV2Address()) return "swap-v2";
    if (getLegacyOptimismRouterAddress()) return "event-only";
    return "none";
  }
  if (chainKey === "base") {
    if (getBaseMirrorRouterV2Address()) return "base-swap";
    if (getMirrorRouterAddressForChain("base")) return "event-only";
    return "none";
  }
  if (chainKey === "arbitrum" && getArbitrumMirrorRouterV2Address()) return "swap-v2";
  if (getMirrorRouterAddressForChain(chainKey)) return "event-only";
  return "none";
}

export function getExecutionChainConfig(
  chainKey: Chain,
): ExecutionChainConfig | undefined {
  if (chainKey === "base") return BASE_MAINNET;
  if (chainKey === "arbitrum") return ARBITRUM_MAINNET;
  if (chainKey === "optimism") return OPTIMISM_MAINNET;
  return undefined;
}

export function getMirrorRouterAddressForChain(
  chainKey: Chain,
): `0x${string}` | undefined {
  const cfg = getExecutionChainConfig(chainKey);
  if (!cfg) return undefined;
  if (chainKey === "optimism") {
    return getOptimismMirrorRouterV2Address() ?? getLegacyOptimismRouterAddress();
  }
  if (chainKey === "base") {
    return getBaseMirrorRouterV2Address() ?? usableRouterAddress(ROUTER_BY_ENV_KEY[cfg.routerEnvKey]);
  }
  if (chainKey === "arbitrum") {
    return getArbitrumMirrorRouterV2Address() ?? usableRouterAddress(ROUTER_BY_ENV_KEY[cfg.routerEnvKey]);
  }
  return usableRouterAddress(ROUTER_BY_ENV_KEY[cfg.routerEnvKey]);
}

export function liveExecutionChainsWithRouter(
  allowedChains: Chain[],
): ExecutionChainConfig[] {
  return LIVE_EXECUTION_CHAINS.filter((c) => allowedChains.includes(c))
    .map((c) => getExecutionChainConfig(c)!)
    .filter((cfg) => Boolean(getMirrorRouterAddressForChain(cfg.chainKey)));
}

export function canExecuteLiveOnChain(
  entryChain: Chain,
  mirrorMode: string,
): boolean {
  return (
    mirrorMode === "live" &&
    LIVE_EXECUTION_CHAINS.includes(entryChain) &&
    Boolean(getMirrorRouterAddressForChain(entryChain))
  );
}

export function liveExecutionSummary(): string {
  const parts = LIVE_EXECUTION_CHAINS.map((c) => {
    const cfg = getExecutionChainConfig(c)!;
    return getMirrorRouterAddressForChain(c)
      ? cfg.label
      : `${cfg.label} (router pending)`;
  });
  return parts.join(" · ");
}

/** Execution chains with a deployed MirrorRouter (from public env vars). */
export function liveExecutionChainsDeployed(): ExecutionChainConfig[] {
  return LIVE_EXECUTION_CHAINS.map((key) => getExecutionChainConfig(key)!).filter(
    (cfg) => Boolean(getMirrorRouterAddressForChain(cfg.chainKey)),
  );
}

export function defaultLiveMirrorChainKeys(): Chain[] {
  return liveExecutionChainsDeployed().map((cfg) => cfg.chainKey);
}
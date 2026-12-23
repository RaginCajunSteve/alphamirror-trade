import { parseAbi } from "viem";
import type { Chain as ViemChain } from "viem/chains";
import type { Chain } from "../types";
import {
  getExecutionChainConfig,
  getMirrorRouterAddressForChain,
} from "../execution-config";

export {
  canExecuteLiveOnChain,
  defaultLiveMirrorChainKeys,
  getLegacyOptimismRouterAddress,
  getMirrorRouterAddressForChain,
  getMirrorRouterCapability,
  getOptimismMirrorRouterV2Address,
  liveExecutionChainsDeployed,
  liveExecutionChainsWithRouter,
  liveExecutionSummary,
} from "../execution-config";

export const mirrorRouterV2Abi = parseAbi([
  "function setMirrorConfig(address alphaWallet, uint256 maxPerTradeUsd, uint256 maxDailyUsd, uint256 userRatioBps)",
  "function pauseMirror(address alphaWallet)",
  "function unpauseMirror(address alphaWallet)",
  "function setUserSlippageBps(uint256 bps)",
  "function USDC() view returns (address)",
  "function executeMirrorSwap((address user, address alphaWallet, bytes32 alphaTxHash, address dex, address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint256 minAmountOut, uint256 deadline) p) returns (uint256 amountOut)",
  "event MirrorSwapExecuted(address indexed user, address indexed alpha, bytes32 indexed alphaTxHash, address dex, address tokenIn, address tokenOut, uint256 amountIn, uint256 amountOut, uint256 usdcNotional)",
]);

export const mirrorRouterAbi = parseAbi([
  "constructor(address _keeper, address _usdc, address _initialSwapTarget)",
  "function setMirrorConfig(address alphaWallet, uint256 maxPerTradeUsd, uint256 maxDailyUsd, uint256 userRatioBps)",
  "function pauseMirror(address alphaWallet)",
  "function unpauseMirror(address alphaWallet)",
  "function supportsSwapExecution() pure returns (bool)",
  "function setAllowedSwapTarget(address target, bool allowed)",
  "function allowedSwapTargets(address) view returns (bool)",
  "function executedSignals(bytes32) view returns (bool)",
  "function usdc() view returns (address)",
  "function executeMirror(address user, address alphaWallet, bytes32 alphaTxHash)",
  "function executeMirrorSwap(address user, address alphaWallet, bytes32 alphaTxHash, address buyToken, uint256 sellAmountUsdc, uint256 minBuyAmount, address swapTarget, bytes swapData) returns (uint256 buyAmount)",
  "event MirrorSwapExecuted(address indexed user, address indexed alpha, bytes32 indexed alphaTxHash, address buyToken, uint256 sellAmountUsdc, uint256 buyAmount)",
]);

export const erc20ApproveAbi = [
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ type: "bool" }],
  },
] as const;

/** @deprecated Use getMirrorRouterAddressForChain("base") */
export function getMirrorRouterAddress(): `0x${string}` | undefined {
  return getMirrorRouterAddressForChain("base");
}

/** @deprecated Use getExecutionChainConfig(chain) */
export function getExecutionViemChain(chainKey: Chain = "base"): ViemChain {
  return getExecutionChainConfig(chainKey)!.viemChain;
}

/** @deprecated Use getExecutionChainConfig(chain).usdcAddress */
export function getExecutionUsdcAddress(chainKey: Chain = "base"): `0x${string}` {
  return getExecutionChainConfig(chainKey)!.usdcAddress;
}
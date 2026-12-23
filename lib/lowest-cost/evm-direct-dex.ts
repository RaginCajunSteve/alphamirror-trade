import { parseAbi } from "viem";

export type DirectDexChain = "ethereum" | "avalanche" | "optimism";

export interface DirectDexPair {
  id: string;
  label: string;
  tokenInSymbol: string;
  tokenOutSymbol: string;
  tokenInAddress: `0x${string}`;
  tokenOutAddress: `0x${string}`;
  decimalsIn: number;
  decimalsOut: number;
  isNativeIn: boolean;
  isNativeOut: boolean;
  defaultAmount: string;
}

export interface DirectDexChainConfig {
  chain: DirectDexChain;
  label: string;
  chainId: number;
  chainHex: `0x${string}`;
  nativeSymbol: string;
  explorerBase: string;
  rpcUrlPublic: string;
  routerName: string;
  routerAddress: `0x${string}`;
  fallbackRouterName?: string;
  fallbackRouterAddress?: `0x${string}`;
  kind: "v2" | "v3";
  quoterAddress?: `0x${string}`;
  feeTiers?: number[];
  /** Router function name for native-in swaps (swapExactETHForTokens on Ethereum, swapExactAVAXForTokens on Trader Joe Avalanche) */
  swapNativeForTokensFn?: "swapExactETHForTokens" | "swapExactAVAXForTokens";
  /** Router function name for native-out swaps */
  swapTokensForNativeFn?: "swapExactTokensForETH" | "swapExactTokensForAVAX";
  pairs: DirectDexPair[];
}

export const DIRECT_DEX_CONFIG: Record<DirectDexChain, DirectDexChainConfig> = {
  ethereum: {
    chain: "ethereum",
    label: "Ethereum Mainnet",
    chainId: 1,
    chainHex: "0x1",
    nativeSymbol: "ETH",
    explorerBase: "https://etherscan.io/tx/",
    rpcUrlPublic: "https://eth.drpc.org",
    routerName: "Uniswap V2 Router02",
    routerAddress: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D",
    kind: "v2",
    swapNativeForTokensFn: "swapExactETHForTokens",
    swapTokensForNativeFn: "swapExactTokensForETH",
    pairs: [
      {
        id: "eth-usdc",
        label: "ETH → USDC",
        tokenInSymbol: "ETH",
        tokenOutSymbol: "USDC",
        tokenInAddress: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
        tokenOutAddress: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // USDC
        decimalsIn: 18,
        decimalsOut: 6,
        isNativeIn: true,
        isNativeOut: false,
        defaultAmount: "0.1",
      },
      {
        id: "eth-usdt",
        label: "ETH → USDT",
        tokenInSymbol: "ETH",
        tokenOutSymbol: "USDT",
        tokenInAddress: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
        tokenOutAddress: "0xdAC17F958D2ee523a2206206994597C13D831ec7", // USDT
        decimalsIn: 18,
        decimalsOut: 6,
        isNativeIn: true,
        isNativeOut: false,
        defaultAmount: "0.1",
      },
      {
        id: "usdc-eth",
        label: "USDC → ETH",
        tokenInSymbol: "USDC",
        tokenOutSymbol: "ETH",
        tokenInAddress: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // USDC
        tokenOutAddress: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // WETH
        decimalsIn: 6,
        decimalsOut: 18,
        isNativeIn: false,
        isNativeOut: true,
        defaultAmount: "250",
      },
    ],
  },
  avalanche: {
    chain: "avalanche",
    label: "Avalanche C-Chain",
    chainId: 43114,
    chainHex: "0xa86a",
    nativeSymbol: "AVAX",
    explorerBase: "https://snowtrace.io/tx/",
    rpcUrlPublic: "https://api.avax.network/ext/bc/C/rpc",
    routerName: "Trader Joe (LFJ) Router",
    routerAddress: "0x60aE616a2155Ee3d9A68541Ba4544862310933d4",
    kind: "v2",
    fallbackRouterName: "Pangolin Router",
    fallbackRouterAddress: "0xE54Ca86531e17Ef3616d22Ca28b0D458b6C89106",
    swapNativeForTokensFn: "swapExactAVAXForTokens",
    swapTokensForNativeFn: "swapExactTokensForAVAX",
    pairs: [
      {
        id: "avax-usdc",
        label: "AVAX → USDC",
        tokenInSymbol: "AVAX",
        tokenOutSymbol: "USDC",
        tokenInAddress: "0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7", // WAVAX
        tokenOutAddress: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", // Native USDC
        decimalsIn: 18,
        decimalsOut: 6,
        isNativeIn: true,
        isNativeOut: false,
        defaultAmount: "1",
      },
      {
        id: "avax-usdt",
        label: "AVAX → USDT",
        tokenInSymbol: "AVAX",
        tokenOutSymbol: "USDT",
        tokenInAddress: "0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7", // WAVAX
        tokenOutAddress: "0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7", // Native USDT
        decimalsIn: 18,
        decimalsOut: 6,
        isNativeIn: true,
        isNativeOut: false,
        defaultAmount: "1",
      },
      {
        id: "usdc-avax",
        label: "USDC → AVAX",
        tokenInSymbol: "USDC",
        tokenOutSymbol: "AVAX",
        tokenInAddress: "0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E", // Native USDC
        tokenOutAddress: "0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7", // WAVAX
        decimalsIn: 6,
        decimalsOut: 18,
        isNativeIn: false,
        isNativeOut: true,
        defaultAmount: "50",
      },
    ],
  },
  optimism: {
    chain: "optimism",
    label: "OP Mainnet",
    chainId: 10,
    chainHex: "0xa",
    nativeSymbol: "ETH",
    explorerBase: "https://optimistic.etherscan.io/tx/",
    rpcUrlPublic: "https://mainnet.optimism.io",
    routerName: "Uniswap V3 SwapRouter02",
    routerAddress: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
    kind: "v3",
    quoterAddress: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
    feeTiers: [500, 3000, 100],
    pairs: [
      {
        id: "eth-usdc",
        label: "ETH → USDC",
        tokenInSymbol: "ETH",
        tokenOutSymbol: "USDC",
        tokenInAddress: "0x4200000000000000000000000000000000000006",
        tokenOutAddress: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
        decimalsIn: 18,
        decimalsOut: 6,
        isNativeIn: true,
        isNativeOut: false,
        defaultAmount: "0.05",
      },
      {
        id: "usdc-eth",
        label: "USDC → ETH",
        tokenInSymbol: "USDC",
        tokenOutSymbol: "ETH",
        tokenInAddress: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
        tokenOutAddress: "0x4200000000000000000000000000000000000006",
        decimalsIn: 6,
        decimalsOut: 18,
        isNativeIn: false,
        isNativeOut: true,
        defaultAmount: "100",
      },
    ],
  },
};

export const V2_ROUTER_ABI = parseAbi([
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function swapExactETHForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)",
  "function swapExactTokensForETH(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
  "function swapExactAVAXForTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable returns (uint256[] amounts)",
  "function swapExactTokensForAVAX(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[] amounts)",
]);

export const ERC20_MIN_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);

export const V3_QUOTER_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

export const V3_SWAP_ROUTER_ABI = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
  "function multicall(bytes[] data) payable returns (bytes[] memory results)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) payable",
]);

export const SWAP_ROUTER02_ADDRESS_THIS = "0x0000000000000000000000000000000000000002" as `0x${string}`;

export function isDirectDexChain(chain: string): chain is DirectDexChain {
  return chain === "ethereum" || chain === "avalanche" || chain === "optimism";
}

export function getDirectDexPair(chain: DirectDexChain, pairId?: string | null): DirectDexPair {
  const cfg = DIRECT_DEX_CONFIG[chain];
  if (pairId) {
    const found = cfg.pairs.find((p) => p.id === pairId.toLowerCase());
    if (found) return found;
  }
  return cfg.pairs[0];
}

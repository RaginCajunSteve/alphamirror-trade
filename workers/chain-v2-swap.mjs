import { getAddress, parseAbi, parseEventLogs, parseUnits, erc20Abi } from "viem";
import { resolveAlphaTxHash } from "./etherscan-client.mjs";
import {
  arbitrumMirrorRouterV2Address,
  arbitrumRouterCapability,
  baseMirrorRouterV2Address,
  baseRouterCapability,
} from "./execution-config.mjs";
import artifact from "../lib/contracts/mirror-router-v2-artifact.json" with { type: "json" };

/**
 * Keeper execution for the audited chain-specific MirrorRouterV2 ports on Base and Arbitrum.
 * Same flow as workers/optimism-swap.mjs, with each chain's USDC/WETH, QuoterV2, and
 * allowlisted Uniswap V3 routers. Base has no SwapRouter v1 (0xE592... is unrelated there),
 * so Base only ever uses SwapRouter02.
 */
export const V2_CHAIN_PARAMS = {
  base: {
    label: "Base",
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    weth: "0x4200000000000000000000000000000000000006",
    quoterV2: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
    dexRouters: ["0x2626664c2603336E57B271c5C0b26F421741e481"],
  },
  arbitrum: {
    label: "Arbitrum One",
    usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    weth: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    quoterV2: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
    dexRouters: [
      "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
      "0xE592427A0AEce92De3Edee1F18E0157C05861564",
    ],
  },
};

const FEE_TIERS = [500, 3000, 100];
const SLIPPAGE_BPS = 100n;
const DEADLINE_SECONDS = 10 * 60;

const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

/** Returns the configured V2 router when this chain is wired to its swap-capable MirrorRouterV2 and the execution router is that address. */
export function chainV2RouterFor(chain, routerAddress, env = {}) {
  if (!routerAddress) return undefined;
  let v2;
  if (chain === "base") {
    if (baseRouterCapability(env) !== "base-swap") return undefined;
    v2 = baseMirrorRouterV2Address(env);
  } else if (chain === "arbitrum") {
    if (arbitrumRouterCapability(env) !== "swap-v2") return undefined;
    v2 = arbitrumMirrorRouterV2Address(env);
  }
  if (!v2 || v2.toLowerCase() !== String(routerAddress).toLowerCase()) return undefined;
  return v2;
}

export function detectChainUsdcWethSide(receipt, alphaWallet, params) {
  if (!receipt || receipt.status === "reverted") return null;
  const alpha = alphaWallet.toLowerCase();
  const usdc = params.usdc.toLowerCase();
  const weth = params.weth.toLowerCase();
  let usdcIn = 0n, usdcOut = 0n, wethIn = 0n, wethOut = 0n;
  for (const log of parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs ?? [] })) {
    const token = log.address.toLowerCase();
    const from = log.args.from.toLowerCase();
    const to = log.args.to.toLowerCase();
    const value = log.args.value;
    if (value <= 0n) continue;
    if (token === usdc) {
      if (to === alpha) usdcIn += value;
      if (from === alpha) usdcOut += value;
    } else if (token === weth) {
      if (to === alpha) wethIn += value;
      if (from === alpha) wethOut += value;
    }
  }
  if (usdcOut > 0n && wethIn > 0n && wethOut === 0n) {
    return { tokenIn: getAddress(params.usdc), tokenOut: getAddress(params.weth), side: "buy" };
  }
  if (wethOut > 0n && usdcIn > 0n && usdcOut === 0n) {
    return { tokenIn: getAddress(params.weth), tokenOut: getAddress(params.usdc), side: "sell" };
  }
  return null;
}

export async function quoteChainExactInput({ publicClient, params, tokenIn, tokenOut, amountIn }) {
  let best = null;
  for (const fee of FEE_TIERS) {
    try {
      const { result } = await publicClient.simulateContract({
        address: params.quoterV2,
        abi: quoterAbi,
        functionName: "quoteExactInputSingle",
        args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
      });
      const amountOut = Array.isArray(result) ? result[0] : result;
      if (typeof amountOut === "bigint" && amountOut > 0n && (!best || amountOut > best.amountOut)) {
        best = { fee, amountOut };
      }
    } catch {
      // Fee tier has no pool or quote failed.
    }
  }
  if (!best) throw new Error(`No Uniswap V3 quote on ${params.label}`);
  const minAmountOut = (best.amountOut * (10_000n - SLIPPAGE_BPS)) / 10_000n;
  if (minAmountOut <= 0n) throw new Error("Quote minAmountOut is zero");
  return { ...best, minAmountOut };
}

async function hasCode(publicClient, address) {
  const code = await publicClient.getBytecode({ address });
  return Boolean(code && code !== "0x");
}

export async function executeChainV2Mirror({ chain, entry, exec, routerAddress, publicClient, walletClient }) {
  const params = V2_CHAIN_PARAMS[chain];
  if (!params) throw new Error(`No MirrorRouterV2 params for ${chain}`);
  if (!(await hasCode(publicClient, routerAddress))) {
    throw new Error(`Configured ${params.label} MirrorRouterV2 has no code`);
  }
  const hash = resolveAlphaTxHash(entry);
  if (!entry.txHashes?.includes(hash) && entry.alphaTxHash !== hash) {
    throw new Error("Missing alpha hash");
  }
  const receipt = await publicClient.getTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("Alpha transaction reverted");
  const side = detectChainUsdcWethSide(receipt, exec.alphaWallet, params);
  if (!side) throw new Error("Alpha trade is not a USDC/WETH swap");

  const tradeUsd = parseUnits(String(exec.tradeUsd), 6);
  if (tradeUsd <= 0n) throw new Error("Invalid trade size");

  let amountIn = tradeUsd;
  if (side.side === "sell") {
    const wethQuote = await quoteChainExactInput({
      publicClient, params, tokenIn: getAddress(params.usdc), tokenOut: getAddress(params.weth), amountIn: tradeUsd,
    });
    amountIn = wethQuote.amountOut;
  }
  const quote = await quoteChainExactInput({
    publicClient, params, tokenIn: side.tokenIn, tokenOut: side.tokenOut, amountIn,
  });
  // The router also enforces an on-chain 30-minute TWAP reference-price floor. This quote
  // minimum can only tighten that floor; it cannot loosen it.
  const deadline = BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS);
  let dex;
  for (const candidate of params.dexRouters) {
    if (await hasCode(publicClient, candidate)) { dex = candidate; break; }
  }
  if (!dex) throw new Error(`No allowlisted Uniswap V3 router has code on ${params.label}`);

  exec.txHash = await walletClient.writeContract({
    address: routerAddress,
    abi: artifact.abi,
    functionName: "executeMirrorSwap",
    args: [{
      user: getAddress(exec.userAddress.toLowerCase()),
      alphaWallet: getAddress(exec.alphaWallet.toLowerCase()),
      alphaTxHash: hash,
      dex,
      tokenIn: side.tokenIn,
      tokenOut: side.tokenOut,
      fee: quote.fee,
      amountIn,
      minAmountOut: quote.minAmountOut,
      deadline,
    }],
  });
  const swapReceipt = await publicClient.waitForTransactionReceipt({ hash: exec.txHash });
  exec.status = swapReceipt.status !== "success" ? "failed" : "executed";
  exec.tokenIn = side.tokenIn;
  exec.tokenOut = side.tokenOut;
  exec.minAmountOut = String(quote.minAmountOut);
  if (exec.status === "executed") {
    const event = parseEventLogs({
      abi: artifact.abi, logs: swapReceipt.logs ?? [], eventName: "MirrorSwapExecuted",
    }).find((log) => log.address.toLowerCase() === String(routerAddress).toLowerCase());
    if (event) exec.amountOut = String(event.args.amountOut);
  }
}

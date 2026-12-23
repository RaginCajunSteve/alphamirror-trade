import { encodeFunctionData, getAddress, parseAbi, parseEventLogs, parseUnits, erc20Abi } from "viem";
import { resolveAlphaTxHash } from "./etherscan-client.mjs";
import { optimismMirrorRouterV2Address, optimismRouterCapability } from "./execution-config.mjs";
import artifact from "../lib/contracts/mirror-router-v2-artifact.json" with { type: "json" };

export const OP_USDC = "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85";
export const OP_WETH = "0x4200000000000000000000000000000000000006";
export const OP_SWAP_ROUTER_02 = "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45";
export const OP_SWAP_ROUTER = "0xE592427A0AEce92De3Edee1F18E0157C05861564";
export const OP_QUOTER_V2 = "0x61fFE014bA17989E743c5F6cB21bF9697530B21e";
const FEE_TIERS = [500, 3000, 100];
const SLIPPAGE_BPS = 100n;
const DEADLINE_SECONDS = 10 * 60;

const quoterAbi = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

const eventOnlyAbi = parseAbi([
  "function executeMirror(address user, address alphaWallet, bytes32 alphaTxHash)",
]);

export function detectOptimismUsdcWethSide(receipt, alphaWallet) {
  if (!receipt || receipt.status === "reverted") return null;
  const alpha = alphaWallet.toLowerCase();
  let usdcIn = 0n;
  let usdcOut = 0n;
  let wethIn = 0n;
  let wethOut = 0n;
  for (const log of parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs ?? [] })) {
    const token = getAddress(log.address);
    const from = log.args.from.toLowerCase();
    const to = log.args.to.toLowerCase();
    const value = log.args.value;
    if (value <= 0n) continue;
    if (token === OP_USDC) {
      if (to === alpha) usdcIn += value;
      if (from === alpha) usdcOut += value;
    } else if (token === OP_WETH) {
      if (to === alpha) wethIn += value;
      if (from === alpha) wethOut += value;
    }
  }
  if (usdcOut > 0n && wethIn > 0n && wethOut === 0n) {
    return { tokenIn: OP_USDC, tokenOut: OP_WETH, side: "buy" };
  }
  if (wethOut > 0n && usdcIn > 0n && usdcOut === 0n) {
    return { tokenIn: OP_WETH, tokenOut: OP_USDC, side: "sell" };
  }
  return null;
}

export async function quoteOptimismExactInput({ publicClient, tokenIn, tokenOut, amountIn }) {
  let best = null;
  for (const fee of FEE_TIERS) {
    try {
      const { result } = await publicClient.simulateContract({
        address: OP_QUOTER_V2,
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
  if (!best) throw new Error("No Uniswap V3 quote on OP Mainnet");
  const minAmountOut = (best.amountOut * (10_000n - SLIPPAGE_BPS)) / 10_000n;
  if (minAmountOut <= 0n) throw new Error("Quote minAmountOut is zero");
  return { ...best, minAmountOut };
}

async function routerHasCode(publicClient, address) {
  const code = await publicClient.getBytecode({ address });
  return Boolean(code && code !== "0x");
}

async function recordEventOnly({ entry, exec, routerAddress, publicClient, walletClient }) {
  const hash = resolveAlphaTxHash(entry);
  exec.txHash = await walletClient.writeContract({
    address: routerAddress,
    abi: eventOnlyAbi,
    functionName: "executeMirror",
    args: [getAddress(exec.userAddress.toLowerCase()), getAddress(exec.alphaWallet.toLowerCase()), hash],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: exec.txHash });
  exec.status = receipt.status !== "success" ? "failed" : "recorded";
}

export async function executeOptimismMirror({ entry, exec, routerAddress, publicClient, walletClient, env }) {
  const capability = optimismRouterCapability(env ?? {});
  const v2 = optimismMirrorRouterV2Address(env ?? {});
  const useV2 = capability === "swap-v2" && v2 && routerAddress.toLowerCase() === v2.toLowerCase();

  if (!useV2) {
    await recordEventOnly({ entry, exec, routerAddress, publicClient, walletClient });
    return;
  }

  if (!(await routerHasCode(publicClient, v2))) {
    throw new Error("Configured Optimism MirrorRouterV2 has no code");
  }

  const hash = resolveAlphaTxHash(entry);
  if (!entry.txHashes?.includes(hash) && entry.alphaTxHash !== hash) {
    throw new Error("Missing alpha hash");
  }
  const receipt = await publicClient.getTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("Alpha transaction reverted");
  const side = detectOptimismUsdcWethSide(receipt, exec.alphaWallet);
  if (!side) throw new Error("Alpha trade is not a USDC/WETH swap");

  const tradeUsd = parseUnits(String(exec.tradeUsd), 6);
  if (tradeUsd <= 0n) throw new Error("Invalid trade size");

  let amountIn = tradeUsd;
  if (side.side === "sell") {
    const wethQuote = await quoteOptimismExactInput({
      publicClient, tokenIn: OP_USDC, tokenOut: OP_WETH, amountIn: tradeUsd,
    });
    amountIn = wethQuote.amountOut;
  }

  const quote = await quoteOptimismExactInput({
    publicClient, tokenIn: side.tokenIn, tokenOut: side.tokenOut, amountIn,
  });
  // The router also enforces an on-chain reference-price floor. This quote minimum
  // can only tighten that floor; a minAmountOut of 1 cannot bypass it.
  const deadline = BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS);
  const dex = (await routerHasCode(publicClient, OP_SWAP_ROUTER_02)) ? OP_SWAP_ROUTER_02 : OP_SWAP_ROUTER;

  exec.txHash = await walletClient.writeContract({
    address: v2,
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
    }).find((log) => log.address.toLowerCase() === v2.toLowerCase());
    if (event) exec.amountOut = String(event.args.amountOut);
  }
}

export function optimismV2SwapCalldata(params) {
  return encodeFunctionData({
    abi: artifact.abi,
    functionName: "executeMirrorSwap",
    args: [params],
  });
}

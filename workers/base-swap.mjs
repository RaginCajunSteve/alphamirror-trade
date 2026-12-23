import { erc20Abi, getAddress, parseEventLogs, parseUnits, zeroAddress } from "viem";
import artifact from "../lib/contracts/mirror-router-artifact.json" with { type: "json" };
import { resolveAlphaTxHash } from "./etherscan-client.mjs";
import { executeOptimismMirror } from "./optimism-swap.mjs";
import { chainV2RouterFor, executeChainV2Mirror } from "./chain-v2-swap.mjs";

export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const ALLOWANCE_HOLDER = "0x0000000000001fF3684f28c67538d4D072C22734";
const { abi } = artifact;

export function detectBaseBuyTokenFromReceipt(receipt, alphaWallet) {
  if (receipt.status === "reverted") return null;
  const tokens = new Set();
  for (const log of parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs: receipt.logs })) {
    const token = getAddress(log.address);
    const { from, to, value } = log.args;
    if (to.toLowerCase() === alphaWallet.toLowerCase() && from !== to && value > 0n &&
        token !== BASE_USDC && token !== zeroAddress) tokens.add(token);
  }
  // Avoid guessing which asset to buy on multi-token receipts.
  return tokens.size === 1 ? [...tokens][0] : null;
}

export async function getBaseSwapQuote({ apiKey, routerAddress, buyToken, sellAmountUsdc }) {
  const params = new URLSearchParams({
    chainId: "8453", taker: routerAddress, sellToken: BASE_USDC,
    buyToken, sellAmount: String(sellAmountUsdc),
  });
  const response = await fetch(`https://api.0x.org/swap/allowance-holder/quote?${params}`, {
    headers: { "0x-version": "v2", "0x-api-key": apiKey },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`0x quote failed (${response.status})`);
  const quote = await response.json();
  const tx = quote.transaction;
  const spender = quote.issues?.allowance?.spender ?? quote.allowanceTarget;
  if (quote.liquidityAvailable === false || !tx || getAddress(tx.to) !== ALLOWANCE_HOLDER ||
      (spender && getAddress(spender) !== ALLOWANCE_HOLDER) ||
      (quote.sellToken && getAddress(quote.sellToken) !== BASE_USDC) ||
      (quote.buyToken && getAddress(quote.buyToken) !== getAddress(buyToken)) ||
      (quote.sellAmount != null && BigInt(quote.sellAmount) !== sellAmountUsdc) ||
      BigInt(tx.value ?? 0) !== 0n || !/^0x([\da-f]{2}){4,}$/i.test(tx.data) ||
      !/^[1-9]\d*$/.test(quote.minBuyAmount)) throw new Error("Invalid Base swap quote");
  return { minBuyAmount: BigInt(quote.minBuyAmount), swapData: tx.data };
}

// Update the persisted execution as soon as a hash exists, even if receipt lookup fails.
export async function executeBaseMirrorSwap({ entry, exec, routerAddress, publicClient, walletClient, apiKey, env }) {
  if (entry.chain === "optimism") {
    await executeOptimismMirror({ entry, exec, routerAddress, publicClient, walletClient, env });
    return;
  }
  // Base / Arbitrum wired to their audited MirrorRouterV2: use the V2 tuple swap.
  // V2 has no legacy executeMirror(address,address,bytes32), so never fall through to it.
  const v2 = chainV2RouterFor(entry.chain, routerAddress, env ?? {});
  if (v2) {
    await executeChainV2Mirror({ chain: entry.chain, entry, exec, routerAddress: v2, publicClient, walletClient });
    return;
  }
  const alpha = getAddress(exec.alphaWallet.toLowerCase());
  const hash = resolveAlphaTxHash(entry);
  const args = [getAddress(exec.userAddress.toLowerCase()), alpha, hash];
  const router = { address: routerAddress, abi };
  let swap = false;
  if (entry.chain === "base" && apiKey && (publicClient.chain?.id ?? 8453) === 8453) {
    try {
      swap = await publicClient.readContract({ ...router, functionName: "supportsSwapExecution" }) === true;
    } catch {
      // Older routers have no capability selector.
    }
  }
  if (swap) {
    if (!entry.txHashes?.includes(hash) && entry.alphaTxHash !== hash) throw new Error("Missing alpha hash");
    const receipt = await publicClient.getTransactionReceipt({ hash });
    const buyToken = detectBaseBuyTokenFromReceipt(receipt, alpha);
    if (!buyToken) throw new Error("No unique buy token");
    const sellAmountUsdc = parseUnits(String(exec.tradeUsd), 6);
    if (sellAmountUsdc <= 0n) throw new Error("Invalid trade size");
    const quote = await getBaseSwapQuote({ apiKey, routerAddress, buyToken, sellAmountUsdc });
    args.push(buyToken, sellAmountUsdc, quote.minBuyAmount, ALLOWANCE_HOLDER, quote.swapData);
    exec.buyToken = buyToken;
    exec.sellAmountUsdc = String(sellAmountUsdc);
  }
  exec.txHash = await walletClient.writeContract({
    ...router, functionName: swap ? "executeMirrorSwap" : "executeMirror", args,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: exec.txHash });
  exec.status = receipt.status !== "success" ? "failed" : swap ? "executed" : "recorded";
  if (exec.status === "executed") {
    const event = parseEventLogs({ abi, logs: receipt.logs ?? [], eventName: "MirrorSwapExecuted" })
      .find(log => log.address.toLowerCase() === routerAddress.toLowerCase() && log.args.alphaTxHash === hash.toLowerCase());
    if (event) exec.buyAmount = String(event.args.buyAmount);
  }
}

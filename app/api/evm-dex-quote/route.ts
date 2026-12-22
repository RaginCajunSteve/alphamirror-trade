import { NextRequest, NextResponse } from "next/server";
import { decodeFunctionResult, encodeFunctionData, formatUnits, parseUnits } from "viem";
import { getIndexerEnv } from "@/lib/indexer/rpc-client";
import { raceJsonRpc } from "@/lib/indexer/fast-rpc";
import {
  DIRECT_DEX_CONFIG,
  V2_ROUTER_ABI,
  getDirectDexPair,
  isDirectDexChain,
} from "@/lib/lowest-cost/evm-direct-dex";
import { EVM_ADDRESS_RE } from "@/lib/validation";

export const dynamic = "force-dynamic";

const ZERO_PREVIEW_RECIPIENT = "0x000000000000000000000000000000000000dEaD" as `0x${string}`;

export async function GET(request: NextRequest) {
  const rawChain = (request.nextUrl.searchParams.get("chain") ?? "ethereum").toLowerCase();
  if (!isDirectDexChain(rawChain)) {
    return NextResponse.json(
      { ok: false, error: "Unsupported chain. Expected ethereum or avalanche." },
      { status: 400 },
    );
  }

  const cfg = DIRECT_DEX_CONFIG[rawChain];
  const pair = getDirectDexPair(rawChain, request.nextUrl.searchParams.get("pair"));
  const amountStr = (request.nextUrl.searchParams.get("amount") ?? pair.defaultAmount).trim();
  const slippageBpsRaw = Number(request.nextUrl.searchParams.get("slippageBps") ?? "100");
  const slippageBps = Number.isFinite(slippageBpsRaw)
    ? Math.max(10, Math.min(1000, Math.floor(slippageBpsRaw)))
    : 100;
  const rawRecipient = (request.nextUrl.searchParams.get("recipient") ?? "").trim();
  const recipient = (EVM_ADDRESS_RE.test(rawRecipient)
    ? rawRecipient
    : ZERO_PREVIEW_RECIPIENT) as `0x${string}`;

  const parsedNum = Number(amountStr);
  if (!Number.isFinite(parsedNum) || parsedNum <= 0) {
    return NextResponse.json(
      { ok: false, error: "Amount must be a positive number." },
      { status: 400 },
    );
  }

  let amountInWei: bigint;
  try {
    amountInWei = parseUnits(amountStr, pair.decimalsIn);
    if (amountInWei <= BigInt(0)) throw new Error("zero amount");
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid token amount precision." },
      { status: 400 },
    );
  }

  const path: `0x${string}`[] = [pair.tokenInAddress, pair.tokenOutAddress];
  const quoteCalldata = encodeFunctionData({
    abi: V2_ROUTER_ABI,
    functionName: "getAmountsOut",
    args: [amountInWei, path],
  });

  const env = await getIndexerEnv();
  const routersToTry: Array<{ name: string; address: `0x${string}` }> = [
    { name: cfg.routerName, address: cfg.routerAddress },
    ...(cfg.fallbackRouterAddress && cfg.fallbackRouterName
      ? [{ name: cfg.fallbackRouterName, address: cfg.fallbackRouterAddress }]
      : []),
  ];

  let quotedRouter = routersToTry[0];
  let amountOutWei: bigint | null = null;
  let lastError = "RPC quote failed";

  for (const router of routersToTry) {
    try {
      const rawHex = await raceJsonRpc<string>(
        cfg.chain,
        "eth_call",
        [{ to: router.address, data: quoteCalldata }, "latest"],
        env,
        4_000,
      );
      if (!rawHex || rawHex === "0x") {
        throw new Error("empty eth_call result");
      }
      const decoded = decodeFunctionResult({
        abi: V2_ROUTER_ABI,
        functionName: "getAmountsOut",
        data: rawHex as `0x${string}`,
      }) as readonly bigint[];
      if (Array.isArray(decoded) && decoded.length >= 2 && decoded[decoded.length - 1] > BigInt(0)) {
        amountOutWei = decoded[decoded.length - 1];
        quotedRouter = router;
        break;
      }
      throw new Error("zero liquidity output");
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  if (amountOutWei === null) {
    return NextResponse.json(
      { ok: false, error: `Live DEX quote unavailable on ${cfg.label}: ${lastError}` },
      { status: 502 },
    );
  }

  const minAmountOutWei = (amountOutWei * BigInt(10_000 - slippageBps)) / BigInt(10_000);
  const amountOutFormatted = Number(formatUnits(amountOutWei, pair.decimalsOut));
  const minAmountOutFormatted = Number(formatUnits(minAmountOutWei, pair.decimalsOut));
  const effectiveRate = parsedNum > 0 ? amountOutFormatted / parsedNum : 0;
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);

  let methodName:
    | "swapExactETHForTokens"
    | "swapExactTokensForETH"
    | "swapExactAVAXForTokens"
    | "swapExactTokensForAVAX";
  let txData: `0x${string}`;
  let txValueHex: `0x${string}`;

  if (pair.isNativeIn) {
    methodName = cfg.swapNativeForTokensFn;
    txData = encodeFunctionData({
      abi: V2_ROUTER_ABI,
      functionName: methodName,
      args: [minAmountOutWei, path, recipient, deadline],
    });
    txValueHex = ("0x" + amountInWei.toString(16)) as `0x${string}`;
  } else {
    methodName = cfg.swapTokensForNativeFn;
    txData = encodeFunctionData({
      abi: V2_ROUTER_ABI,
      functionName: methodName,
      args: [amountInWei, minAmountOutWei, path, recipient, deadline],
    });
    txValueHex = "0x0";
  }

  return NextResponse.json(
    {
      ok: true,
      chain: cfg.chain,
      chainLabel: cfg.label,
      chainId: cfg.chainId,
      chainHex: cfg.chainHex,
      routerName: quotedRouter.name,
      routerAddress: quotedRouter.address,
      pair: {
        id: pair.id,
        label: pair.label,
        tokenInSymbol: pair.tokenInSymbol,
        tokenOutSymbol: pair.tokenOutSymbol,
        tokenInAddress: pair.tokenInAddress,
        tokenOutAddress: pair.tokenOutAddress,
        isNativeIn: pair.isNativeIn,
        decimalsIn: pair.decimalsIn,
        decimalsOut: pair.decimalsOut,
      },
      amountIn: amountStr,
      amountInWei: amountInWei.toString(),
      amountOutWei: amountOutWei.toString(),
      amountOutFormatted: Number(amountOutFormatted.toFixed(pair.decimalsOut === 6 ? 4 : 6)),
      minAmountOutWei: minAmountOutWei.toString(),
      minAmountOutFormatted: Number(minAmountOutFormatted.toFixed(pair.decimalsOut === 6 ? 4 : 6)),
      effectiveRate: Number(effectiveRate.toFixed(6)),
      slippageBps,
      deadline: Number(deadline),
      methodName,
      path,
      unsignedTx: {
        to: quotedRouter.address,
        data: txData,
        value: txValueHex,
        chainId: cfg.chainId,
        chainHex: cfg.chainHex,
      },
      quotedAt: new Date().toISOString(),
    },
    {
      headers: { "Cache-Control": "no-store" },
    },
  );
}

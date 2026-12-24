import { NextRequest, NextResponse } from "next/server";
import {
  SUNSWAP_V2_ROUTER,
  TRON_TOKENS,
  TRON_ZERO_ADDRESS,
  decodeUint256ArrayHex,
  encodeGetAmountsOutParam,
  formatBaseUnits,
  parseDecimalToBaseUnits,
  resolveTronToken,
  tronApiFetch,
} from "@/lib/tron";

export async function GET(req: NextRequest) {
  const tokenInRaw = (req.nextUrl.searchParams.get("tokenIn") ?? "TRX").trim();
  const tokenOutRaw = (req.nextUrl.searchParams.get("tokenOut") ?? "USDT").trim();
  const amountInRaw = (req.nextUrl.searchParams.get("amountIn") ?? "100").trim();
  const slippageBpsRaw = Number(req.nextUrl.searchParams.get("slippageBps") ?? "100");
  const slippageBps = Number.isFinite(slippageBpsRaw)
    ? Math.max(10, Math.min(1000, Math.round(slippageBpsRaw)))
    : 100;

  const tokenIn = resolveTronToken(tokenInRaw);
  const tokenOut = resolveTronToken(tokenOutRaw);
  if (!tokenIn || !tokenOut) {
    return NextResponse.json(
      { error: "Unsupported TRON tokenIn or tokenOut (use TRX, USDT, USDD, JST, SUN, or a T... TRC-20 address)." },
      { status: 400 },
    );
  }
  if (tokenIn.wrappedAddress === tokenOut.wrappedAddress) {
    return NextResponse.json(
      { error: "tokenIn and tokenOut must be different tokens." },
      { status: 400 },
    );
  }

  const amountInBase = parseDecimalToBaseUnits(amountInRaw, tokenIn.decimals);
  if (!amountInBase) {
    return NextResponse.json(
      { error: "Invalid amountIn (expected a positive decimal number)." },
      { status: 400 },
    );
  }

  const wtrx = TRON_TOKENS.WTRX.address;
  const candidatePaths: string[][] =
    tokenIn.wrappedAddress === wtrx || tokenOut.wrappedAddress === wtrx
      ? [[tokenIn.wrappedAddress, tokenOut.wrappedAddress]]
      : [
          [tokenIn.wrappedAddress, tokenOut.wrappedAddress],
          [tokenIn.wrappedAddress, wtrx, tokenOut.wrappedAddress],
        ];

  let bestAmountOut = BigInt(0);
  let bestPath: string[] = candidatePaths[0];
  let provider: "trongrid" | "publicnode" = "trongrid";
  let highThroughput = false;
  let lastError = "No SunSwap V2 liquidity found for this pair";

  for (const path of candidatePaths) {
    try {
      const param = encodeGetAmountsOutParam(amountInBase, path);
      const res = await tronApiFetch<{ constant_result?: string[]; result?: { message?: string } }>(
        "/wallet/triggerconstantcontract",
        {
          method: "POST",
          allowPublicNodeFallback: true,
          timeoutMs: 7000,
          body: {
            owner_address: TRON_ZERO_ADDRESS,
            contract_address: SUNSWAP_V2_ROUTER,
            function_selector: "getAmountsOut(uint256,address[])",
            parameter: param,
            visible: true,
          },
        },
      );
      provider = res.provider;
      highThroughput = res.highThroughput;
      const hex = res.data?.constant_result?.[0];
      if (!hex) continue;
      const amounts = decodeUint256ArrayHex(hex);
      const out = amounts[amounts.length - 1] ?? BigInt(0);
      if (out > bestAmountOut) {
        bestAmountOut = out;
        bestPath = path;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : "SunSwap quote RPC failed";
    }
  }

  if (bestAmountOut <= BigInt(0)) {
    return NextResponse.json({ error: lastError }, { status: 502 });
  }

  const minAmountOutBase = (bestAmountOut * BigInt(10_000 - slippageBps)) / BigInt(10_000);
  const amountInNum = Number(formatBaseUnits(amountInBase, tokenIn.decimals, 6));
  const amountOutNum = Number(formatBaseUnits(bestAmountOut, tokenOut.decimals, 6));
  const effectivePrice = amountInNum > 0 ? amountOutNum / amountInNum : 0;
  const deadline = Math.floor(Date.now() / 1000) + 600;

  const isTrxIn = Boolean(tokenIn.isNative);
  const isTrxOut = Boolean(tokenOut.isNative);
  const functionSelector = isTrxIn
    ? "swapExactETHForTokens(uint256,address[],address,uint256)"
    : isTrxOut
      ? "swapExactTokensForETH(uint256,uint256,address[],address,uint256)"
      : "swapExactTokensForTokens(uint256,uint256,address[],address,uint256)";

  return NextResponse.json(
    {
      chain: "tron",
      dex: "SunSwap V2",
      routerAddress: SUNSWAP_V2_ROUTER,
      tokenIn: {
        symbol: tokenIn.symbol,
        address: tokenIn.address,
        decimals: tokenIn.decimals,
        amount: amountInRaw,
        amountBase: amountInBase.toString(),
      },
      tokenOut: {
        symbol: tokenOut.symbol,
        address: tokenOut.address,
        decimals: tokenOut.decimals,
        amount: formatBaseUnits(bestAmountOut, tokenOut.decimals, 6),
        amountBase: bestAmountOut.toString(),
      },
      minAmountOut: formatBaseUnits(minAmountOutBase, tokenOut.decimals, 6),
      minAmountOutBase: minAmountOutBase.toString(),
      slippageBps,
      effectivePrice: Math.round(effectivePrice * 1e6) / 1e6,
      route: bestPath,
      feeLimitSun: 100_000_000, // 100 TRX cap for TRON Energy/Bandwidth safety
      unsignedTxTemplate: {
        contractAddress: SUNSWAP_V2_ROUTER,
        functionSelector,
        callValueSun: isTrxIn ? amountInBase.toString() : "0",
        feeLimitSun: 100_000_000,
        deadline,
        path: bestPath,
        amountInBase: amountInBase.toString(),
        amountOutMinBase: minAmountOutBase.toString(),
        requiresApproval: !isTrxIn,
        approvalToken: !isTrxIn ? tokenIn.address : null,
      },
      provider,
      highThroughput,
      nonCustodial: true,
      quotedAt: new Date().toISOString(),
    },
    {
      headers: {
        "Cache-Control": "public, max-age=0, must-revalidate, s-maxage=10, stale-while-revalidate=20",
      },
    },
  );
}

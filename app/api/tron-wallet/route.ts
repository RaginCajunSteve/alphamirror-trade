import { NextRequest, NextResponse } from "next/server";
import { getDataContext } from "@/lib/data-adapter";
import {
  KNOWN_TRON_CONTRACTS,
  SUNPUMP_ROUTER,
  SUNSWAP_V2_ROUTER,
  SUNSWAP_V3_ROUTER,
  TRON_TOKEN_BY_ADDRESS,
  TRON_ZERO_ADDRESS,
  decodeUint256ArrayHex,
  encodeGetAmountsOutParam,
  tronApiFetch,
  tronAddressExplorerUrl,
  tronTxExplorerUrl,
} from "@/lib/tron";
import { isTronAddress } from "@/lib/validation";

const WALLET_CACHE_TTL_SECONDS = 60;

interface TronGridAccountResp {
  data?: Array<{
    address?: string;
    balance?: number;
    trc20?: Array<Record<string, string>>;
    create_time?: number;
    latest_opration_time?: number;
  }>;
}

interface TronResourceResp {
  freeNetLimit?: number;
  freeNetUsed?: number;
  NetLimit?: number;
  NetUsed?: number;
  EnergyLimit?: number;
  EnergyUsed?: number;
}

interface TronTrc20TxResp {
  data?: Array<{
    transaction_id?: string;
    block_timestamp?: number;
    from?: string;
    to?: string;
    value?: string;
    type?: string;
    token_info?: {
      symbol?: string;
      address?: string;
      decimals?: number;
      name?: string;
    };
  }>;
}

async function fetchTrxUsdPrice(): Promise<number> {
  try {
    const param = encodeGetAmountsOutParam(BigInt(100_000_000), [
      "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR",
      "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    ]);
    const { data } = await tronApiFetch<{ constant_result?: string[] }>(
      "/wallet/triggerconstantcontract",
      {
        method: "POST",
        allowPublicNodeFallback: true,
        timeoutMs: 5000,
        body: {
          owner_address: TRON_ZERO_ADDRESS,
          contract_address: SUNSWAP_V2_ROUTER,
          function_selector: "getAmountsOut(uint256,address[])",
          parameter: param,
          visible: true,
        },
      },
    );
    const hex = data?.constant_result?.[0];
    if (hex) {
      const amounts = decodeUint256ArrayHex(hex);
      if (amounts.length >= 2) {
        const px = Number(amounts[1]) / 1e6 / 100;
        if (Number.isFinite(px) && px > 0.02 && px < 5) return px;
      }
    }
  } catch {
    // Fallback below
  }
  return 0.28;
}

export async function GET(req: NextRequest) {
  const address = (req.nextUrl.searchParams.get("address") ?? "").trim();
  if (!isTronAddress(address)) {
    return NextResponse.json(
      { error: "Invalid TRON Base58Check address (expected 34-char T... address)." },
      { status: 400 },
    );
  }

  const cacheKey = `tron-wallet:${address}`;
  const { kv } = await getDataContext();
  if (kv && req.nextUrl.searchParams.get("refresh") !== "1") {
    try {
      const cached = await kv.get(cacheKey, "json");
      if (cached) {
        return NextResponse.json(cached, {
          headers: {
            "Cache-Control": "public, max-age=0, must-revalidate, s-maxage=30, stale-while-revalidate=60",
            "X-Cache": "HIT",
          },
        });
      }
    } catch {
      // Cache miss fallback
    }
  }

  try {
    const [acctRes, resourceRes, trc20Res, trxUsd] = await Promise.all([
      tronApiFetch<TronGridAccountResp>(`/v1/accounts/${encodeURIComponent(address)}`, {
        timeoutMs: 7000,
      }).catch(async () => {
        const fb = await tronApiFetch<{ balance?: number }>("/wallet/getaccount", {
          method: "POST",
          allowPublicNodeFallback: true,
          timeoutMs: 6000,
          body: { address, visible: true },
        });
        return {
          data: { data: [{ address, balance: fb.data?.balance ?? 0, trc20: [] }] } as TronGridAccountResp,
          provider: fb.provider,
          highThroughput: fb.highThroughput,
        };
      }),
      tronApiFetch<TronResourceResp>("/wallet/getaccountresource", {
        method: "POST",
        allowPublicNodeFallback: true,
        timeoutMs: 6000,
        body: { address, visible: true },
      }).catch(() => ({ data: {} as TronResourceResp, provider: "trongrid" as const, highThroughput: false })),
      tronApiFetch<TronTrc20TxResp>(
        `/v1/accounts/${encodeURIComponent(address)}/transactions/trc20?limit=20&only_confirmed=true`,
        { timeoutMs: 7000 },
      ).catch(() => ({ data: { data: [] } as TronTrc20TxResp, provider: "trongrid" as const, highThroughput: false })),
      fetchTrxUsdPrice(),
    ]);

    const acct = acctRes.data?.data?.[0];
    const trxBalance = typeof acct?.balance === "number" ? acct.balance / 1e6 : 0;
    const trxUsdValue = Math.round(trxBalance * trxUsd * 100) / 100;

    // Parse TRC-20 balances (Account Profiling skill workflow)
    const tokenList: Array<{
      address: string;
      symbol: string;
      name: string;
      amount: number;
      usdValue: number | null;
    }> = [];
    for (const entry of acct?.trc20 ?? []) {
      for (const [contractAddr, rawAmount] of Object.entries(entry)) {
        const known = TRON_TOKEN_BY_ADDRESS[contractAddr];
        const decimals = known?.decimals ?? 6;
        const parsed = Number(rawAmount) / Math.pow(10, decimals);
        if (!Number.isFinite(parsed) || parsed <= 0) continue;
        const isStable = known?.symbol === "USDT" || known?.symbol === "USDD";
        const isWtrx = known?.symbol === "WTRX";
        tokenList.push({
          address: contractAddr,
          symbol: known?.symbol ?? `${contractAddr.slice(0, 5)}...${contractAddr.slice(-4)}`,
          name: known?.name ?? "TRC-20 Token",
          amount: Math.round(parsed * 1e6) / 1e6,
          usdValue: isStable
            ? Math.round(parsed * 100) / 100
            : isWtrx
              ? Math.round(parsed * trxUsd * 100) / 100
              : null,
        });
      }
    }
    tokenList.sort((a, b) => (b.usdValue ?? 0) - (a.usdValue ?? 0) || b.amount - a.amount);

    const resData = resourceRes.data ?? {};
    const bandwidthLimit = (resData.freeNetLimit ?? 600) + (resData.NetLimit ?? 0);
    const bandwidthUsed = (resData.freeNetUsed ?? 0) + (resData.NetUsed ?? 0);
    const energyLimit = resData.EnergyLimit ?? 0;
    const energyUsed = resData.EnergyUsed ?? 0;

    const recentActivity = (trc20Res.data?.data ?? []).slice(0, 15).map((tx) => {
      const decimals = tx.token_info?.decimals ?? 6;
      const amount = tx.value ? Number(tx.value) / Math.pow(10, decimals) : 0;
      const from = tx.from ?? "";
      const to = tx.to ?? "";
      const direction = from === address ? "OUT" : "IN";
      const counterparty = direction === "OUT" ? to : from;
      const venue =
        KNOWN_TRON_CONTRACTS[from] ||
        KNOWN_TRON_CONTRACTS[to] ||
        (to === SUNSWAP_V2_ROUTER || from === SUNSWAP_V2_ROUTER
          ? "SunSwap V2"
          : to === SUNSWAP_V3_ROUTER || from === SUNSWAP_V3_ROUTER
            ? "SunSwap V3"
            : to === SUNPUMP_ROUTER || from === SUNPUMP_ROUTER
              ? "SunPump"
              : "TRC-20 Transfer");
      return {
        txId: tx.transaction_id ?? "",
        explorerUrl: tx.transaction_id ? tronTxExplorerUrl(tx.transaction_id) : null,
        timestamp: tx.block_timestamp ?? null,
        symbol: tx.token_info?.symbol ?? "TRC-20",
        tokenAddress: tx.token_info?.address ?? "",
        amount: Number.isFinite(amount) ? Math.round(amount * 1e6) / 1e6 : 0,
        direction,
        counterparty,
        venue,
      };
    });

    const knownTokensUsd = tokenList.reduce((sum, t) => sum + (t.usdValue ?? 0), 0);
    const payload = {
      address,
      chain: "tron" as const,
      explorerUrl: tronAddressExplorerUrl(address),
      trxBalance: Math.round(trxBalance * 1e6) / 1e6,
      trxUsdPrice: Math.round(trxUsd * 1e4) / 1e4,
      trxUsdValue,
      totalKnownUsdValue: Math.round((trxUsdValue + knownTokensUsd) * 100) / 100,
      resources: {
        bandwidthUsed,
        bandwidthLimit,
        energyUsed,
        energyLimit,
      },
      tokens: tokenList.slice(0, 12),
      recentActivity,
      provider: acctRes.provider,
      highThroughput: acctRes.highThroughput,
      fetchedAt: new Date().toISOString(),
    };

    if (kv) {
      await kv
        .put(cacheKey, JSON.stringify(payload), { expirationTtl: WALLET_CACHE_TTL_SECONDS })
        .catch(() => {});
    }

    return NextResponse.json(payload, {
      headers: {
        "Cache-Control": "public, max-age=0, must-revalidate, s-maxage=30, stale-while-revalidate=60",
        "X-Cache": "MISS",
      },
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to fetch TRON wallet data" },
      { status: 502 },
    );
  }
}

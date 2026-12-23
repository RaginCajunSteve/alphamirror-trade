import { NextRequest, NextResponse } from "next/server";
import { getLeaderboardFromIndexer } from "@/lib/indexer/leaderboard";
import { getCachedLeaderboard } from "@/lib/indexer/leaderboard-cache";
import { getDataContext } from "@/lib/data-adapter";
import { WATCH_CHAINS } from "@/lib/network-config";
import type { Chain, Window } from "@/lib/types";
import { withBinanceBscWallets } from "@/lib/indexer/binance-bsc-leaderboard";

const windows: Window[] = ["30d", "90d", "180d"];

export async function GET(request: NextRequest) {
  const raw = request.nextUrl.searchParams.get("window") ?? "90d";
  const window = (windows.includes(raw as Window) ? raw : "90d") as Window;
  const rawChain = request.nextUrl.searchParams.get("chain")?.toLowerCase() ?? null;
  const chainFilter = rawChain && WATCH_CHAINS.includes(rawChain as Chain) ? (rawChain as Chain) : null;

  const bypass =
    request.nextUrl.searchParams.get("refresh") === "1" ||
    /(?:^|,)\s*no-cache\s*(?:,|$|=)/i.test(request.headers.get("cache-control") ?? "");
  const { data, status } = await getCachedLeaderboard(window, {
    ...(await getDataContext()),
    compute: getLeaderboardFromIndexer,
    bypass,
  });

  // BSC discovery from the Binance Web3 on-chain leaderboard (official binance-onchain-copy-trader
  // address source). KV-cached, 4 s timeout, and falls back to the unchanged payload on any error.
  const ctx = await getDataContext();
  const merged =
    !chainFilter || chainFilter === "bsc"
      ? await withBinanceBscWallets(data, { kv: ctx.kv, waitUntil: ctx.waitUntil })
      : data;

  // Temporary read-only probe: reports how the Binance Web3 endpoints answer from the Cloudflare edge.
  if (request.nextUrl.searchParams.get("binanceProbe") === "1") {
    const probe = async (url: string, init?: RequestInit) => {
      const t0 = Date.now();
      try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) });
        const text = await res.text();
        return { status: res.status, ms: Date.now() - t0, body: text.slice(0, 160) };
      } catch (e) {
        return { error: e instanceof Error ? `${e.name}: ${e.message}` : String(e), ms: Date.now() - t0 };
      }
    };
    const lb = "https://web3.binance.com/bapi/defi/v1/public/wallet-direct/market/leaderboard/query?chainId=56&period=30d&tag=ALL&sortBy=0&orderBy=0&pageNo=0&pageSize=20";
    return NextResponse.json({
      colo: request.headers.get("cf-ray"),
      leaderboardDefault: await probe(lb),
      leaderboardWithHeaders: await probe(lb, { headers: { "Accept-Encoding": "identity", "User-Agent": "alphamirror-binance-web3/1.0", Accept: "application/json" } }),
      leaderboardViaWww: await probe(lb.replace("https://web3.binance.com", "https://www.binance.com")),
      positionsViaWww: await probe("https://www.binance.com/bapi/defi/v3/public/wallet-direct/buw/wallet/address/pnl/active-position-list/ai?chainId=56&address=0xcaae4805b6ccccfad73fa0a118980b30bc4bbe39&offset=0", { headers: { clienttype: "web", clientversion: "1.2.0" } }),
      positions: await probe("https://web3.binance.com/bapi/defi/v3/public/wallet-direct/buw/wallet/address/pnl/active-position-list/ai?chainId=56&address=0xcaae4805b6ccccfad73fa0a118980b30bc4bbe39&offset=0", { headers: { clienttype: "web", clientversion: "1.2.0", "User-Agent": "binance-web3/1.4 (Skill)" } }),
    }, { headers: { "Cache-Control": "no-store" } });
  }

  const payload = chainFilter
    ? { ...merged, wallets: merged.wallets.filter((w) => w.chainsActive.includes(chainFilter)) }
    : merged;

  return NextResponse.json(payload, {
    headers: {
      "x-leaderboard-cache": status,
      "Cache-Control": bypass
        ? "no-store"
        : "public, max-age=60, s-maxage=120, stale-while-revalidate=600",
    },
  });
}

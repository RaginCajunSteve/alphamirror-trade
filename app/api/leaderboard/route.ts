import { NextRequest, NextResponse } from "next/server";
import { getLeaderboardFromIndexer } from "@/lib/indexer/leaderboard";
import { getCachedLeaderboard } from "@/lib/indexer/leaderboard-cache";
import { getDataContext } from "@/lib/data-adapter";
import { WATCH_CHAINS } from "@/lib/network-config";
import { isRetiredChain } from "@/lib/retired-chains";
import { isBurnAddress } from "@/lib/indexer/shared/burn-addresses.mjs";
import type { Chain, Window } from "@/lib/types";
import { withBinanceBscWallets } from "@/lib/indexer/binance-bsc-leaderboard";

const windows: Window[] = ["30d", "90d", "180d"];

export async function GET(request: NextRequest) {
  const raw = request.nextUrl.searchParams.get("window") ?? "90d";
  const window = (windows.includes(raw as Window) ? raw : "90d") as Window;
  const rawChain = request.nextUrl.searchParams.get("chain")?.toLowerCase() ?? null;
  const retiredChain = isRetiredChain(rawChain);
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
    retiredChain
      ? data
      : !chainFilter || chainFilter === "bsc"
        ? await withBinanceBscWallets(data, { kv: ctx.kv, waitUntil: ctx.waitUntil })
        : data;

  const payload = retiredChain
    ? { ...merged, wallets: [] }
    : chainFilter
      ? { ...merged, wallets: merged.wallets.filter((w) => w.chainsActive.includes(chainFilter)) }
      : merged;

  const safePayload = {
    ...payload,
    wallets: payload.wallets.filter((w) => !isBurnAddress(w.address)),
  };

  // The leaderboard table never reads equityCurve (about half of the raw JSON). Drop it from the
  // list response unless a caller explicitly asks for it with ?include=equityCurve.
  const includeEquityCurve = (request.nextUrl.searchParams.get("include") ?? "")
    .split(",")
    .map((part) => part.trim())
    .includes("equityCurve");
  const responsePayload = includeEquityCurve
    ? safePayload
    : {
        ...safePayload,
        wallets: safePayload.wallets.map((wallet) => {
          const { equityCurve: _equityCurve, ...rest } = wallet;
          void _equityCurve;
          return rest;
        }),
      };

  return NextResponse.json(responsePayload, {
    headers: {
      "x-leaderboard-cache": status,
      "Cache-Control": bypass
        ? "no-store"
        : "public, max-age=0, must-revalidate, s-maxage=120, stale-while-revalidate=600",
    },
  });
}

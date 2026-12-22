import { NextRequest, NextResponse } from "next/server";
import { getLeaderboardFromIndexer } from "@/lib/indexer/leaderboard";
import { getCachedLeaderboard } from "@/lib/indexer/leaderboard-cache";
import { getDataContext } from "@/lib/data-adapter";
import { WATCH_CHAINS } from "@/lib/network-config";
import type { Chain, Window } from "@/lib/types";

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

  const payload = chainFilter
    ? { ...data, wallets: data.wallets.filter((w) => w.chainsActive.includes(chainFilter)) }
    : data;

  return NextResponse.json(payload, {
    headers: {
      "x-leaderboard-cache": status,
      "Cache-Control": bypass
        ? "no-store"
        : "public, max-age=60, s-maxage=120, stale-while-revalidate=600",
    },
  });
}

import { NextRequest, NextResponse } from "next/server";
import { getLeaderboardFromIndexer } from "@/lib/indexer/leaderboard";
import { getCachedLeaderboard } from "@/lib/indexer/leaderboard-cache";
import { getDataContext } from "@/lib/data-adapter";
import type { Window } from "@/lib/types";

const windows: Window[] = ["30d", "90d", "180d"];

export async function GET(request: NextRequest) {
  const raw = request.nextUrl.searchParams.get("window") ?? "90d";
  const window = (windows.includes(raw as Window) ? raw : "90d") as Window;
  const bypass = request.nextUrl.searchParams.get("refresh") === "1" ||
    /(?:^|,)\s*no-cache\s*(?:,|$|=)/i.test(request.headers.get("cache-control") ?? "");
  const { data, status } = await getCachedLeaderboard(window, {
    ...await getDataContext(),
    compute: getLeaderboardFromIndexer,
    bypass,
  });
  return NextResponse.json(data, {
    headers: {
      "x-leaderboard-cache": status,
      "Cache-Control": "public, max-age=60",
    },
  });
}

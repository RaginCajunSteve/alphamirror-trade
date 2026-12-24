import { NextRequest, NextResponse } from "next/server";
import { getDataContext } from "@/lib/data-adapter";
import { fetchStellarWalletSnapshot, StellarHorizonError } from "@/lib/stellar";
import { isStellarAddress } from "@/lib/validation";

const WALLET_CACHE_TTL_SECONDS = 60;

/** Read-only Stellar account profile from Horizon (balances, trustlines, payments, SDEX/pool trades). */
export async function GET(req: NextRequest) {
  const address = (req.nextUrl.searchParams.get("address") ?? "").trim();
  if (!isStellarAddress(address)) {
    return NextResponse.json(
      { error: "Invalid Stellar address (expected a 56-character G... account with a valid checksum)." },
      { status: 400 },
    );
  }

  const cacheKey = `stellar-wallet:${address}`;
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
    const payload = await fetchStellarWalletSnapshot(address, { timeoutMs: 8000, limit: 25 });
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
    const status = err instanceof StellarHorizonError ? err.status : 502;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to fetch Stellar wallet data" },
      { status: status >= 400 && status < 600 ? status : 502 },
    );
  }
}

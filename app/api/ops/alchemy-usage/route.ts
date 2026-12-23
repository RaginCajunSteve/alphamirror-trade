import { NextRequest, NextResponse } from "next/server";
import { isOpsAdmin } from "@/lib/wallet-auth";
import { getDataContext } from "@/lib/data-adapter";

const CACHE_KEY = "alchemy-usage-summary:v1";
const FRESH_MS = 10 * 60_000;
const USAGE_URLS = [
  "https://admin-api.alchemy.com/v1/usage/summary",
  "https://api.g.alchemy.com/admin-api/v1/usage/summary",
];

function isoDate(d: Date) {
  return d.toISOString().slice(0, 10);
}

async function fetchUsage(adminKey: string) {
  const end = new Date();
  const start = new Date(end.getTime() - 7 * 86_400_000);
  const qs = new URLSearchParams({
    startDate: isoDate(start),
    endDate: isoDate(end),
    metrics: "amount,usd",
  });
  let lastError = "usage unavailable";
  for (const base of USAGE_URLS) {
    const res = await fetch(`${base}?${qs}`, {
      headers: { Authorization: `Bearer ${adminKey}`, Accept: "application/json" },
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) return res.json();
    lastError = `HTTP ${res.status}`;
  }
  throw new Error(lastError);
}

export async function GET(request: NextRequest) {
  if (!(await isOpsAdmin(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const adminKey = process.env.ALCHEMY_ADMIN_ACCESS_KEY?.trim();
  if (!adminKey) {
    return NextResponse.json(
      { error: "ALCHEMY_ADMIN_ACCESS_KEY is not configured", configured: false },
      { status: 503 },
    );
  }

  const { kv } = await getDataContext();
  if (kv) {
    try {
      const cached = (await kv.get(CACHE_KEY, "json")) as { at: number; data: unknown } | null;
      if (cached && Date.now() - cached.at < FRESH_MS) {
        return NextResponse.json({ cached: true, ...((cached.data as object) ?? {}) });
      }
    } catch {
      // Live fetch if cache read fails.
    }
  }

  try {
    const data = await fetchUsage(adminKey);
    if (kv) {
      try {
        await kv.put(CACHE_KEY, JSON.stringify({ at: Date.now(), data }), { expirationTtl: 3600 });
      } catch {
        // Ignore cache write failures.
      }
    }
    return NextResponse.json({ cached: false, data });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "usage fetch failed" },
      { status: 502 },
    );
  }
}

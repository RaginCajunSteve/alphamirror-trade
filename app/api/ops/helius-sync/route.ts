import { createHmac, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function authorized(request: NextRequest): boolean {
  const secret = process.env.OPS_ADMIN_SECRET;
  const supplied = request.headers.get("x-ops-secret") || "";
  if (!secret || !supplied) return false;
  return safeEqual(secret, supplied);
}

export async function POST(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const sessionSecret = process.env.SESSION_SECRET;
  if (!sessionSecret) {
    return NextResponse.json(
      { error: "SESSION_SECRET not configured" },
      { status: 503 },
    );
  }

  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", sessionSecret)
    .update(`helius-sync:${ts}`)
    .digest("base64url");

  const baseUrl = (
    process.env.NEXT_PUBLIC_APP_URL || "https://alphamirror.trade"
  ).replace(/\/+$/, "");

  try {
    const upstream = await fetch(`${baseUrl}/ops/helius-sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-ops-internal-ts": ts,
        "x-ops-internal-sig": sig,
      },
      signal: AbortSignal.timeout(15_000),
    });

    const data = await upstream.json().catch(() => ({
      synced: false,
      error: "Invalid upstream response",
    }));

    return NextResponse.json(data, { status: upstream.status });
  } catch {
    return NextResponse.json(
      { synced: false, error: "Failed to reach Helius sync worker" },
      { status: 502 },
    );
  }
}

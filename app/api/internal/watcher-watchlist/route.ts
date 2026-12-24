/**
 * Authenticated read-only watchlist endpoint for the self-hosted Rust EVM
 * WebSocket watcher. Returns only active mirror alphaWallets grouped by their
 * allowed EVM chains so the watcher filters locally with minimal noise.
 */
import { NextRequest, NextResponse } from "next/server";
import { readDataJson } from "@/lib/data-adapter";
import {
  WATCHER_SIGNATURE_HEADER,
  WATCHER_TIMESTAMP_HEADER,
  buildWatcherWatchlist,
  getEvmWatcherSecret,
  verifyWatchlistRequestAuth,
  type WatcherMirrorRow,
} from "@/lib/evm-watcher-auth";

export async function GET(request: NextRequest) {
  const secret = getEvmWatcherSecret(process.env as Record<string, string | undefined>);
  if (!secret) {
    return NextResponse.json(
      { error: "EVM watcher secret is not configured" },
      { status: 503 },
    );
  }

  const auth = verifyWatchlistRequestAuth({
    secret,
    authorizationHeader: request.headers.get("authorization"),
    timestampHeader: request.headers.get(WATCHER_TIMESTAMP_HEADER),
    signatureHeader: request.headers.get(WATCHER_SIGNATURE_HEADER),
  });
  if (!auth.ok) {
    return NextResponse.json(
      { error: "unauthorized", reason: auth.reason },
      { status: 401 },
    );
  }

  const mirrors = await readDataJson<WatcherMirrorRow[]>("mirrors.json", []);
  const watchlist = buildWatcherWatchlist(mirrors);
  return NextResponse.json(
    { ok: true, ...watchlist },
    { headers: { "Cache-Control": "no-store" } },
  );
}

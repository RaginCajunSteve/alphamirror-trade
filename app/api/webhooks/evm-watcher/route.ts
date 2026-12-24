/**
 * Self-hosted Rust EVM WebSocket watcher webhook receiver.
 *
 * Authenticates signed payloads using EVM_WATCHER_SECRET with constant-time
 * HMAC-SHA256 verification and a 5-minute timestamp replay window, then feeds
 * matched active-mirror events into the shared mirror-queue dedupe pipeline.
 */
import { NextRequest, NextResponse } from "next/server";
import { getDataContext } from "@/lib/data-adapter";
import {
  WATCHER_SIGNATURE_HEADER,
  WATCHER_TIMESTAMP_HEADER,
  getEvmWatcherSecret,
  normalizeEvmWatcherChain,
  processEvmWatcherWebhook,
  verifyEvmWatcherHmac,
  type EvmWatcherWebhookPayload,
} from "@/lib/evm-watcher-auth";

export async function POST(request: NextRequest) {
  const secret = getEvmWatcherSecret(process.env as Record<string, string | undefined>);
  if (!secret) {
    return NextResponse.json(
      { error: "EVM watcher secret is not configured" },
      { status: 503 },
    );
  }

  const rawBody = await request.text();
  const auth = verifyEvmWatcherHmac({
    secret,
    timestampHeader: request.headers.get(WATCHER_TIMESTAMP_HEADER),
    signatureHeader: request.headers.get(WATCHER_SIGNATURE_HEADER),
    rawBody,
  });
  if (!auth.ok) {
    return NextResponse.json(
      { error: "invalid signature", reason: auth.reason },
      { status: 401 },
    );
  }

  let payload: EvmWatcherWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as EvmWatcherWebhookPayload;
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  const chain = normalizeEvmWatcherChain(payload?.chain);
  if (!chain) {
    return NextResponse.json({ error: "unsupported or missing chain" }, { status: 400 });
  }
  if (!Array.isArray(payload.events)) {
    return NextResponse.json({ error: "events must be an array" }, { status: 400 });
  }

  const { kv } = await getDataContext();
  const result = await processEvmWatcherWebhook({ payload, chain, kv });
  return NextResponse.json(result);
}

/**
 * Alchemy Address Activity webhook receiver.
 *
 * Required:
 *   ALCHEMY_WEBHOOK_SIGNING_KEY  HMAC key from the webhook detail page
 * Optional:
 *   ALCHEMY_NOTIFY_AUTH_TOKEN    Notify API token, used only if address sync is added later
 *
 * This route does not create live Alchemy webhooks.
 */
import { NextRequest, NextResponse } from "next/server";
import { getDataContext } from "@/lib/data-adapter";
import { verifyAlchemySignature, webhookEventIds } from "@/lib/alchemy-webhook";
import { LEADERBOARD_KV_KEYS } from "@/lib/indexer/constants";

const DEDUPE_PREFIX = "alchemy-webhook:";
const DEDUPE_TTL = 7 * 24 * 3600;

export async function POST(request: NextRequest) {
  const signingKey = process.env.ALCHEMY_WEBHOOK_SIGNING_KEY?.trim();
  if (!signingKey) {
    return NextResponse.json({ error: "ALCHEMY_WEBHOOK_SIGNING_KEY is not configured" }, { status: 503 });
  }

  const rawBody = await request.text();
  const signature = request.headers.get("x-alchemy-signature");
  if (!verifyAlchemySignature(rawBody, signature, signingKey)) {
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  let payload: {
    id?: string;
    type?: string;
    event?: { network?: string; activity?: Array<{ fromAddress?: string; toAddress?: string; hash?: string }> };
  };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  const { kv } = await getDataContext();
  const ids = webhookEventIds(payload);
  let duplicate = false;
  if (kv) {
    for (const id of ids) {
      const seen = await kv.get(`${DEDUPE_PREFIX}${id}`, "json");
      if (seen) {
        duplicate = true;
        break;
      }
    }
    if (!duplicate) {
      for (const id of ids) {
        await kv.put(`${DEDUPE_PREFIX}${id}`, JSON.stringify({ at: Date.now() }), { expirationTtl: DEDUPE_TTL });
      }
    }
  }

  if (!duplicate && kv) {
    const activity = payload.event?.activity ?? [];
    const addresses = new Set<string>();
    for (const row of activity) {
      if (row.fromAddress) addresses.add(row.fromAddress.toLowerCase());
      if (row.toAddress) addresses.add(row.toAddress.toLowerCase());
    }
    if (addresses.size) {
      const existing = ((await kv.get(LEADERBOARD_KV_KEYS.candidates, "json")) as Array<{
        address?: string;
        chains?: string[];
        lastSeen?: number;
        source?: string;
      }> | null) ?? [];
      const now = Math.floor(Date.now() / 1000);
      const byAddr = new Map(existing.map((row) => [String(row.address ?? "").toLowerCase(), row]));
      for (const address of addresses) {
        if (!/^0x[0-9a-f]{40}$/.test(address)) continue;
        const prev = byAddr.get(address) ?? { address, chains: [], lastSeen: 0, source: "alchemy-webhook" };
        prev.lastSeen = now;
        byAddr.set(address, prev);
      }
      await kv.put(LEADERBOARD_KV_KEYS.candidates, JSON.stringify([...byAddr.values()]));
    }
  }

  return NextResponse.json({
    ok: true,
    duplicate,
    ingested: duplicate ? 0 : (payload.event?.activity?.length ?? 0),
    notifyConfigured: Boolean(process.env.ALCHEMY_NOTIFY_AUTH_TOKEN?.trim()),
  });
}

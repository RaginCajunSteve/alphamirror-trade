import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyAlchemySignature(rawBody: string, signature: string | null, signingKey: string): boolean {
  if (!signature || !signingKey) return false;
  const digest = createHmac("sha256", signingKey).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(digest);
  const b = Buffer.from(signature);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function webhookEventIds(payload: {
  id?: string;
  event?: { activity?: Array<{ hash?: string; logIndex?: string | number; uniqueId?: string }> };
}): string[] {
  const ids = new Set<string>();
  if (payload.id) ids.add(`event:${payload.id}`);
  for (const row of payload.event?.activity ?? []) {
    if (row.uniqueId) ids.add(`uid:${row.uniqueId}`);
    else if (row.hash) ids.add(`tx:${row.hash}:${row.logIndex ?? 0}`);
  }
  return [...ids];
}

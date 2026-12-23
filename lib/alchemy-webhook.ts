import { createHmac, timingSafeEqual } from "node:crypto";

export const ALCHEMY_WEBHOOK_NETWORK_CHAIN: Record<string, string> = {
  ETH_MAINNET: "ethereum",
  BASE_MAINNET: "base",
  ARB_MAINNET: "arbitrum",
  OPT_MAINNET: "optimism",
  MATIC_MAINNET: "polygon",
  POLYGON_MAINNET: "polygon",
  BNB_MAINNET: "bsc",
  UNICHAIN_MAINNET: "unichain",
  LINEA_MAINNET: "linea",
  AVAX_MAINNET: "avalanche",
  SCROLL_MAINNET: "scroll",
};

export function alchemyWebhookChain(network: string | undefined): string | null {
  if (!network) return null;
  return ALCHEMY_WEBHOOK_NETWORK_CHAIN[network] ?? ALCHEMY_WEBHOOK_NETWORK_CHAIN[network.toUpperCase()] ?? null;
}

function parseSigningKeyMap(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string" && value.trim()) out[key] = value.trim();
    }
    return out;
  } catch {
    return {};
  }
}

export function alchemyWebhookSigningKeys(
  env: Record<string, string | undefined>,
  network?: string,
  webhookId?: string,
): string[] {
  const keys: string[] = [];
  const add = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (trimmed && !keys.includes(trimmed)) keys.push(trimmed);
  };

  const mapped = parseSigningKeyMap(env.ALCHEMY_WEBHOOK_SIGNING_KEYS);
  if (webhookId) add(mapped[webhookId]);
  if (network) {
    add(mapped[network]);
    add(mapped[network.toUpperCase()]);
    add(env[`ALCHEMY_WEBHOOK_SIGNING_KEY_${network.toUpperCase()}`]);
  }
  add(env.ALCHEMY_WEBHOOK_SIGNING_KEY);
  for (const value of Object.values(mapped)) add(value);
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("ALCHEMY_WEBHOOK_SIGNING_KEY_")) add(value);
  }
  return keys;
}

export function verifyAlchemySignatureAny(
  rawBody: string,
  signature: string | null,
  signingKeys: string[],
): boolean {
  return signingKeys.some((key) => verifyAlchemySignature(rawBody, signature, key));
}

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

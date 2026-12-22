import type { KvBinding } from "../data-adapter";
import type { Chain } from "../types";
import type { WalletEnrichment } from "./enrich";

export const WALLET_ENRICH_FRESH_MS = 10 * 60_000;
export const WALLET_ENRICH_TTL_SECONDS = 3600;

const inFlight = new Map<string, Promise<WalletEnrichment>>();

type Options = {
  kv?: KvBinding | null;
  compute: (address: string, chains: Chain[]) => Promise<WalletEnrichment>;
  waitUntil?: (task: Promise<void>) => void;
  bypass?: boolean;
  now?: () => number;
};

type Entry = {
  cachedAt: number;
  data: WalletEnrichment;
};

export function walletEnrichCacheKey(address: string, chains: Chain[]): string {
  const normAddr = address.trim().toLowerCase();
  const normChains = Array.from(new Set(chains)).sort().join(",");
  return `wallet-enrich:${normAddr}:${normChains}`;
}

function validEntry(value: unknown, address: string): value is Entry {
  const entry = value as Partial<Entry> | null;
  const data = entry?.data;
  return (
    Number.isFinite(entry?.cachedAt) &&
    typeof data?.address === "string" &&
    data.address.toLowerCase() === address.toLowerCase() &&
    Array.isArray(data.activity) &&
    Array.isArray(data.swapActivity) &&
    typeof data.totalTxCount === "number" &&
    typeof data.recentTransferCount === "number" &&
    typeof data.dexSwapCount === "number" &&
    typeof data.live === "boolean" &&
    Array.isArray(data.swapErrors)
  );
}

export async function getCachedWalletEnrichment(
  address: string,
  chains: Chain[],
  { kv, compute, waitUntil, bypass, now = Date.now }: Options,
): Promise<{
  data: WalletEnrichment;
  status: "hit" | "stale" | "miss" | "bypass";
  enrichedAt: string;
}> {
  const key = walletEnrichCacheKey(address, chains);

  function refresh() {
    const pending = inFlight.get(key);
    if (pending) return pending;

    const task = (async () => {
      const data = await compute(address, chains);
      if (kv) {
        try {
          await kv.put(key, JSON.stringify({ cachedAt: now(), data }), {
            expirationTtl: WALLET_ENRICH_TTL_SECONDS,
          });
        } catch {
          // A failed cache write must still return the computed enrichment.
        }
      }
      return data;
    })().finally(() => inFlight.delete(key));

    inFlight.set(key, task);
    return task;
  }

  if (kv && !bypass) {
    let entry: unknown;
    try {
      entry = await kv.get(key, "json");
    } catch {
      // KV may throw on malformed JSON or transient errors.
    }
    if (validEntry(entry, address)) {
      const age = now() - entry.cachedAt;
      const enrichedAt = new Date(entry.cachedAt).toISOString();
      const hasErrors = Array.isArray(entry.data.swapErrors) && entry.data.swapErrors.length > 0;
      const freshWindow = hasErrors ? 60_000 : WALLET_ENRICH_FRESH_MS;
      if (age >= 0 && age < freshWindow) {
        return { data: entry.data, status: "hit", enrichedAt };
      }
      if (age >= WALLET_ENRICH_FRESH_MS && age < WALLET_ENRICH_TTL_SECONDS * 1000) {
        const task = refresh().then(() => {}, () => {});
        try {
          waitUntil?.(task);
        } catch {
          // Background refresh still runs if waitUntil context is unavailable.
        }
        return { data: entry.data, status: "stale", enrichedAt };
      }
    }
  }

  const data = await refresh();
  return {
    data,
    status: bypass ? "bypass" : "miss",
    enrichedAt: new Date(now()).toISOString(),
  };
}

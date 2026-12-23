import type { KvBinding } from "../data-adapter";
import { stripRetiredWallets } from "./shared/retired-chains.mjs";
import { stripBurnRows } from "./shared/burn-addresses.mjs";
import type { Window } from "../types";
import type { LeaderboardResponse } from "./leaderboard";

const FRESH_MS = 5 * 60_000;
const TTL_SECONDS = 3600;
const inFlight = new Map<Window, Promise<LeaderboardResponse>>();

type Options = {
  kv?: KvBinding | null;
  compute: (window: Window) => Promise<LeaderboardResponse>;
  waitUntil?: (task: Promise<void>) => void;
  bypass?: boolean;
  now?: () => number;
};

type Entry = { cachedAt: number; data: LeaderboardResponse };

function withoutRetiredChains(data: LeaderboardResponse): LeaderboardResponse {
  return { ...data, wallets: stripBurnRows(stripRetiredWallets(data.wallets)) };
}

function validEntry(value: unknown, window: Window): value is Entry {
  const entry = value as Partial<Entry> | null;
  const data = entry?.data;
  return Number.isFinite(entry?.cachedAt) && data?.window === window &&
    (data.source === "indexer-live" || data.source === "indexer-stub") &&
    typeof data.enrichedAt === "string" &&
    (data.scoredAt === null || typeof data.scoredAt === "string") &&
    Array.isArray(data.pipeline) && Array.isArray(data.wallets);
}

export async function getCachedLeaderboard(
  window: Window,
  { kv, compute, waitUntil, bypass, now = Date.now }: Options,
): Promise<{ data: LeaderboardResponse; status: "hit" | "stale" | "miss" | "bypass" }> {
  const key = `leaderboard-cache:${window}`;

  function refresh() {
    const pending = inFlight.get(window);
    if (pending) return pending;

    const task = (async () => {
      const data = await compute(window);
      if (kv) {
        try {
          await kv.put(key, JSON.stringify({ cachedAt: now(), data }), {
            expirationTtl: TTL_SECONDS,
          });
        } catch {
          // A failed cache write must still return the computed response.
        }
      }
      return data;
    })().finally(() => inFlight.delete(window));
    inFlight.set(window, task);
    return task;
  }

  if (kv && !bypass) {
    let entry: unknown;
    try {
      entry = await kv.get(key, "json");
    } catch {
      // KV also throws when the stored JSON cannot be decoded.
    }
    if (validEntry(entry, window)) {
      const age = now() - entry.cachedAt;
      if (age >= 0 && age < FRESH_MS) return { data: withoutRetiredChains(entry.data), status: "hit" };
      if (age >= FRESH_MS && age < TTL_SECONDS * 1000) {
        const task = refresh().then(() => {}, () => {});
        try {
          waitUntil?.(task);
        } catch {
          // The refresh is already running even if the context has expired.
        }
        return { data: withoutRetiredChains(entry.data), status: "stale" };
      }
    }
  }
  return { data: withoutRetiredChains(await refresh()), status: bypass ? "bypass" : "miss" };
}

import { getPublicStatus } from "./status";
import type { PublicStatus } from "./types";

/**
 * Short in-isolate cache of the public status used by the root-layout maintenance banner.
 *
 * MaintenanceBanner renders on every page, and getPublicStatus() reads two KV keys each time.
 * Memoizing the result (and any in-flight promise) per isolate for 30-60 s removes those reads
 * from repeat renders. A maintenance change can therefore take up to the TTL to show in the
 * banner on a given isolate; /status and /api/status keep calling getPublicStatus() directly.
 */
export const BANNER_STATUS_TTL_MS = 45_000;

let cached: { at: number; value: PublicStatus } | null = null;
let inflight: Promise<PublicStatus> | null = null;

type Loader = () => Promise<PublicStatus>;

export async function getBannerPublicStatus(
  options: { now?: number; ttlMs?: number; load?: Loader } = {},
): Promise<PublicStatus> {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? BANNER_STATUS_TTL_MS;
  const load = options.load ?? getPublicStatus;

  if (cached && now - cached.at < ttlMs && now >= cached.at) return cached.value;
  if (inflight) return inflight;

  const pending = load()
    .then((value) => {
      cached = { at: options.now ?? Date.now(), value };
      return value;
    })
    .finally(() => {
      if (inflight === pending) inflight = null;
    });
  inflight = pending;
  return pending;
}

export function resetBannerPublicStatusCache(): void {
  cached = null;
  inflight = null;
}

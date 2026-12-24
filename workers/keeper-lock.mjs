/**
 * Single-run lease for keeper queue processing.
 *
 * The Alchemy webhook can trigger alpha-wallet-keeper right after queueing a signal,
 * and the 2-minute cron keeps running as a fallback sweep. Workers KV has no
 * compare-and-swap, so this lease is best effort: a writer claims the lock, reads it
 * back, and only proceeds if its own token is stored. The existing tx-hash dedupe in
 * keeperTick ("webhook + poll race" check) remains the final guard against executing
 * the same alpha trade twice.
 *
 * A trigger that finds the lock held sets a "rerun" flag. The holder re-checks the
 * queue and that flag before releasing, and performs at most ONE follow-up pass so a
 * signal queued mid-run is not left waiting for the next cron tick.
 */

export const KEEPER_LOCK_KEY = "keeper:queue-lock.json";
export const KEEPER_RERUN_KEY = "keeper:queue-rerun.json";

// KV enforces a minimum expirationTtl of 60 s. The lease must outlive the longest
// keeperTick; if a holder dies, the lease expires and the cron sweep resumes.
export const KEEPER_LOCK_TTL_SECONDS = 120;
export const KEEPER_RERUN_TTL_SECONDS = 600;
// Small delay before the read-back so a competing write in the same location is visible.
export const KEEPER_LOCK_VERIFY_DELAY_MS = 150;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readJson(kv, key) {
  try {
    return (await kv.get(key, "json")) ?? null;
  } catch {
    return null;
  }
}

async function deleteKey(kv, key) {
  if (typeof kv.delete === "function") {
    await kv.delete(key);
    return;
  }
  // Fallback for bindings without delete: overwrite with an expired marker.
  await kv.put(key, JSON.stringify({ released: true, expiresAt: 0 }), { expirationTtl: 60 });
}

function lockIsLive(lock, now) {
  return Boolean(lock && typeof lock === "object" && lock.token && Number(lock.expiresAt) > now);
}

/** Try to claim the lease. Returns the token on success, otherwise null. */
export async function acquireKeeperLock(kv, { now = Date.now, ttlSeconds = KEEPER_LOCK_TTL_SECONDS,
  verifyDelayMs = KEEPER_LOCK_VERIFY_DELAY_MS, source = "unknown" } = {}) {
  const existing = await readJson(kv, KEEPER_LOCK_KEY);
  if (lockIsLive(existing, now())) return null;

  const token = crypto.randomUUID();
  const record = { token, source, acquiredAt: now(), expiresAt: now() + ttlSeconds * 1000 };
  await kv.put(KEEPER_LOCK_KEY, JSON.stringify(record), { expirationTtl: Math.max(60, ttlSeconds) });
  if (verifyDelayMs > 0) await sleep(verifyDelayMs);
  const stored = await readJson(kv, KEEPER_LOCK_KEY);
  return stored && stored.token === token ? token : null;
}

/** Release the lease only if this holder still owns it. */
export async function releaseKeeperLock(kv, token) {
  const stored = await readJson(kv, KEEPER_LOCK_KEY);
  if (stored && stored.token === token) await deleteKey(kv, KEEPER_LOCK_KEY);
}

export async function markKeeperRerun(kv, source = "unknown", now = Date.now) {
  await kv.put(KEEPER_RERUN_KEY, JSON.stringify({ source, at: now() }), { expirationTtl: KEEPER_RERUN_TTL_SECONDS });
}

async function takeRerunFlag(kv) {
  const flag = await readJson(kv, KEEPER_RERUN_KEY);
  if (flag && !flag.released) {
    await deleteKey(kv, KEEPER_RERUN_KEY);
    return true;
  }
  return false;
}

/**
 * Run keeperTick under the lease.
 *
 * - Lock held by another run: record a rerun request and return { ran: false }.
 * - Otherwise run keeperTick once, then at most one follow-up pass when a rerun was
 *   requested or new entries are queued. Entries that were already queued before the
 *   first pass but stayed "queued" (e.g. no eligible mirror) do not cause a follow-up.
 * - The lease is always released in finally.
 */
export async function runKeeperExclusive(kv, env, keeperTick, { source = "unknown", ...lockOptions } = {}) {
  const token = await acquireKeeperLock(kv, { ...lockOptions, source });
  if (!token) {
    await markKeeperRerun(kv, source, lockOptions.now ?? Date.now);
    return { ran: false, reason: "locked", processed: 0, passes: 0 };
  }

  let processed = 0;
  let passes = 0;
  let followUp = false;
  try {
    const before = await readJson(kv, "mirror-queue.json");
    const beforeIds = new Set((Array.isArray(before) ? before : [])
      .filter((entry) => entry && entry.status === "queued")
      .map((entry) => entry.id));
    // Clear stale rerun requests; this pass will see anything already queued.
    await takeRerunFlag(kv);

    processed += Number(await keeperTick(kv, env)) || 0;
    passes = 1;

    const requested = await takeRerunFlag(kv);
    const after = await readJson(kv, "mirror-queue.json");
    const arrived = Array.isArray(after) && after.some((entry) =>
      entry && entry.status === "queued" && !beforeIds.has(entry.id));
    if (requested || arrived) {
      followUp = true;
      processed += Number(await keeperTick(kv, env)) || 0;
      passes = 2;
    }
  } finally {
    await releaseKeeperLock(kv, token);
  }
  return { ran: true, processed, passes, followUp };
}

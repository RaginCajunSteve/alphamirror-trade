import { getStripe } from "@/lib/stripe";
import { effectivePlan, stripeVerifier } from "./subscription-status";
import { stackedPassExpiry } from "./pro-passes";
import { readDataJson, writeDataJson } from "./data-adapter";
import type {
  FeedbackEntry,
  MirrorConfig,
  MirrorExecution,
  MirrorStatus,
  PlanId,
  RevenueStats,
  Subscription,
} from "./types";
import { plans } from "./pricing";

export async function listFeedback(): Promise<FeedbackEntry[]> {
  return readDataJson<FeedbackEntry[]>("feedback.json", []);
}

export async function addFeedback(entry: FeedbackEntry): Promise<void> {
  const items = await listFeedback();
  items.push(entry);
  await writeDataJson("feedback.json", items);
}

// EVM addresses allow checksum casing. Solana's base58 alphabet is case-sensitive.
function sameOwner(stored: string, user: string): boolean {
  return stored === user || (
    /^0x[0-9a-f]{40}$/i.test(user) &&
    typeof stored === "string" && stored.toLowerCase() === user.toLowerCase()
  );
}

export async function listMirrors(userAddress?: string): Promise<MirrorConfig[]> {
  const mirrors = await readDataJson<MirrorConfig[]>("mirrors.json", []);
  if (!userAddress) return mirrors;
  return mirrors.filter((m) => sameOwner(m.userAddress, userAddress));
}

export async function upsertMirror(mirror: MirrorConfig): Promise<MirrorConfig | null> {
  const mirrors = await readDataJson<MirrorConfig[]>("mirrors.json", []);
  const idx = mirrors.findIndex((m) => m.id === mirror.id);
  if (idx >= 0 && !sameOwner(mirrors[idx].userAddress, mirror.userAddress)) return null;
  if (idx >= 0) mirrors[idx] = mirror;
  else mirrors.push(mirror);
  await writeDataJson("mirrors.json", mirrors);
  return mirror;
}

export async function deleteMirror(
  id: string,
  userAddress: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const result = await deleteMirrors([id], userAddress);
  if (result.removed.includes(id)) return { ok: true };
  if (result.forbidden.includes(id)) return { ok: false, error: "forbidden" };
  return { ok: false, error: "not_found" };
}

export async function deleteMirrors(
  ids: string[],
  userAddress: string,
): Promise<{ removed: string[]; notFound: string[]; forbidden: string[] }> {
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  const mirrors = await readDataJson<MirrorConfig[]>("mirrors.json", []);
  const toRemove = new Set<string>();
  const notFound: string[] = [];
  const forbidden: string[] = [];

  for (const id of uniqueIds) {
    const existing = mirrors.find((m) => m.id === id);
    if (!existing) {
      notFound.push(id);
      continue;
    }
    if (!sameOwner(existing.userAddress, userAddress)) {
      forbidden.push(id);
      continue;
    }
    toRemove.add(id);
  }

  if (forbidden.length) return { removed: [], notFound, forbidden };
  if (toRemove.size > 0) {
    await writeDataJson(
      "mirrors.json",
      mirrors.filter((m) => !toRemove.has(m.id) || !sameOwner(m.userAddress, userAddress)),
    );
  }

  return { removed: [...toRemove], notFound, forbidden };
}

export async function updateMirrorsStatus(
  ids: string[],
  userAddress: string,
  status: MirrorStatus,
  loaded?: MirrorConfig[],
): Promise<{
  updated: MirrorConfig[];
  notFound: string[];
  forbidden: string[];
}> {
  const uniqueIds = [...new Set(ids.filter(Boolean))];
  const mirrors = loaded ?? await readDataJson<MirrorConfig[]>("mirrors.json", []);
  const updated: MirrorConfig[] = [];
  const notFound: string[] = [];
  const forbidden: string[] = [];

  for (const id of uniqueIds) {
    const idx = mirrors.findIndex((m) => m.id === id);
    if (idx < 0) {
      notFound.push(id);
      continue;
    }
    if (!sameOwner(mirrors[idx].userAddress, userAddress)) {
      forbidden.push(id);
      continue;
    }
    mirrors[idx] = { ...mirrors[idx], status };
    updated.push(mirrors[idx]);
  }

  if (forbidden.length) return { updated: [], notFound, forbidden };
  if (updated.length > 0) {
    await writeDataJson("mirrors.json", mirrors);
  }

  return { updated, notFound, forbidden };
}

async function verifySubscription(id: string) {
  return stripeVerifier(getStripe(), {
    read: key => readDataJson(key, null),
    write: writeDataJson,
  })(id);
}

export async function getSubscription(userAddress: string): Promise<Subscription> {
  return (await resolveSubscription(userAddress)).subscription;
}

export async function resolveSubscription(userAddress: string) {
  const subs = await readDataJson<Subscription[]>("subscriptions.json", []);
  const row: Subscription = subs.find(s => sameOwner(s.userAddress, userAddress)) ?? {
    userAddress, plan: "free", startedAt: new Date().toISOString(),
  };
  let stripeStatus: string | undefined;
  const plan = await effectivePlan(row, async id => {
    stripeStatus = await verifySubscription(id);
    return stripeStatus;
  });
  return { subscription: { ...row, plan }, stripeStatus };
}

export async function setSubscription(
  userAddress: string,
  plan: PlanId,
  stripe?: {
    stripeCustomerId?: string;
    stripeSubscriptionId?: string;
    /** Custom Pro expiry (ISO). Defaults to 30 days from now for Pro. */
    expiresAt?: string;
  },
): Promise<Subscription> {
  const subs = await readDataJson<Subscription[]>("subscriptions.json", []);
  const idx = subs.findIndex(
    (s) => sameOwner(s.userAddress, userAddress),
  );
  const { expiresAt, ...stripeIds } = stripe ?? {};
  const row: Subscription = {
    userAddress,
    plan,
    startedAt: new Date().toISOString(),
    expiresAt:
      plan === "pro"
        ? expiresAt ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
        : undefined,
    ...stripeIds,
  };
  if (idx >= 0) subs[idx] = { ...subs[idx], ...row };
  else subs.push(row);
  await writeDataJson("subscriptions.json", subs);
  return row;
}

function findSubscription(subs: Subscription[], userAddress: string) {
  return subs.find((s) => sameOwner(s.userAddress, userAddress));
}

/** Stored row as written (not passed through effectivePlan). */
export async function getStoredSubscription(
  userAddress: string,
): Promise<Subscription | undefined> {
  return findSubscription(await readDataJson<Subscription[]>("subscriptions.json", []), userAddress);
}

const MAX_PASS_SESSIONS_PER_WALLET = 50;

/**
 * Grant or extend a one-time Pro pass exactly once per Checkout Session.
 * Applied session IDs are recorded on the wallet's own subscription row, so the grant and
 * its idempotency marker land in a single KV write and duplicate deliveries of
 * checkout.session.completed / async_payment_succeeded cannot add days twice.
 * Returns the new pass expiry, or null when this session was already applied.
 */
export async function grantProPass(
  userAddress: string,
  passDays: number,
  sessionId: string,
  stripeCustomerId?: string,
): Promise<string | null> {
  const subs = await readDataJson<Subscription[]>("subscriptions.json", []);
  const existing = findSubscription(subs, userAddress);
  if (existing?.passSessionIds?.includes(sessionId)) return null;
  const passExpiresAt = stackedPassExpiry(existing, passDays);
  const row: Subscription = {
    ...(existing ?? { userAddress, startedAt: new Date().toISOString() }),
    plan: "pro",
    passExpiresAt,
    passSessionIds: [...(existing?.passSessionIds ?? []), sessionId].slice(-MAX_PASS_SESSIONS_PER_WALLET),
    ...(stripeCustomerId ? { stripeCustomerId } : {}),
  };
  const next = existing ? subs.map((s) => (s === existing ? row : s)) : [...subs, row];
  await writeDataJson("subscriptions.json", next);
  return passExpiresAt;
}

export async function listExecutions(userAddress?: string): Promise<MirrorExecution[]> {
  const rows = await readDataJson<MirrorExecution[]>("mirror-executions.json", []);
  if (!userAddress) return rows;
  return rows.filter((e) => sameOwner(e.userAddress, userAddress));
}

export async function addExecution(row: MirrorExecution): Promise<MirrorExecution> {
  const rows = await readDataJson<MirrorExecution[]>("mirror-executions.json", []);
  rows.push(row);
  await writeDataJson("mirror-executions.json", rows.slice(-500));
  return row;
}

export async function getRevenueStats(): Promise<RevenueStats> {
  const stats = await readDataJson<RevenueStats | null>("revenue.json", null);
  if (stats) return stats;

  const executions = await listExecutions();
  const subs = await readDataJson<Subscription[]>("subscriptions.json", []);
  const proCount = subs.filter((s) => s.plan === "pro").length;

  return {
    totalFeesUsd: executions.reduce((s, e) => s + e.platformFeeUsd, 0),
    totalSubscriptionUsd: proCount * plans.pro.priceUsdMonthly,
    executionCount: executions.length,
    lastUpdated: new Date().toISOString(),
  };
}

export async function recordRevenueDelta(
  feeUsd: number,
  subscriptionUsd = 0,
  baseline?: RevenueStats,
): Promise<RevenueStats> {
  const stats = baseline ?? await getRevenueStats();
  const next: RevenueStats = {
    totalFeesUsd: stats.totalFeesUsd + feeUsd,
    totalSubscriptionUsd: stats.totalSubscriptionUsd + subscriptionUsd,
    executionCount: stats.executionCount + (feeUsd > 0 ? 1 : 0),
    lastUpdated: new Date().toISOString(),
  };
  await writeDataJson("revenue.json", next);
  return next;
}

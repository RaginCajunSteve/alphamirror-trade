import Stripe from "stripe";
import type { Subscription, MirrorConfig, PlanId } from "./types";

type CacheEntry = { status: string; until: number };
type Cache = {
  read(key: string): Promise<CacheEntry | null>;
  write(key: string, entry: CacheEntry): Promise<void>;
};
type Verify = (id: string) => Promise<string | undefined>;

export function missingSubscription(error: unknown) {
  return error instanceof Object && "code" in error && error.code === "resource_missing";
}

export function stripeVerifier(stripe: Stripe | null, cache: Cache): Verify {
  return async id => {
    if (!stripe) return;
    const key = `stripe-sub-verify-${encodeURIComponent(id)}.json`;
    const cached = await cache.read(key).catch(() => null);
    if (cached && cached.until > Date.now()) return cached.status;

    let status: string;
    try {
      status = (await stripe.subscriptions.retrieve(id)).status;
    } catch (error) {
      status = missingSubscription(error) ? "missing" : "unknown";
    }
    // Retry outages sooner, while avoiding a request on every keeper tick.
    const until = Date.now() + (status === "unknown" ? 60_000 : 3_600_000);
    await cache.write(key, { status, until }).catch(() => {});
    return status;
  };
}

export function keeperVerifier(secret: string | undefined, cache: Cache) {
  if (!secret) return;
  return stripeVerifier(new Stripe(secret, {
    httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 0, timeout: 5000,
  }), cache);
}

const ownerWallets = new Set([walletKey("0x1A3Fb6EEbee78003d0140ebD4B46Fe0ebd22C45c")]);

export async function effectivePlan(row: Subscription, verify?: Verify): Promise<PlanId> {
  if (ownerWallets.has(walletKey(row.userAddress))) return "pro";
  if (row.plan !== "pro") return "free";
  if (!row.expiresAt || Date.parse(row.expiresAt) > Date.now()) return "pro";
  if (!row.stripeSubscriptionId) return "free";
  if (!Number.isFinite(Date.parse(row.expiresAt))) return "pro";
  const status = await verify?.(row.stripeSubscriptionId);
  return status && ["missing", "canceled", "unpaid", "incomplete_expired"].includes(status)
    ? "free" : "pro";
}

function walletKey(address: string) {
  return /^0x[0-9a-f]{40}$/i.test(address) ? address.toLowerCase() : address;
}

export async function eligibleMirrors(mirrors: MirrorConfig[], load: () => Promise<Subscription[]>, verify?: Verify) {
  const active = mirrors.filter(m => m.status === "active");
  if (!active.some(m => m.mode === "live")) return active;
  const live = new Set(active.filter(m => m.mode === "live").map(m => walletKey(m.userAddress)));
  const owners = new Set(ownerWallets);
  for (const row of await load()) {
    const owner = walletKey(row.userAddress);
    if (live.has(owner) && await effectivePlan(row, verify) === "pro") owners.add(owner);
  }
  return active.filter(m => m.mode !== "live" || owners.has(walletKey(m.userAddress)));
}

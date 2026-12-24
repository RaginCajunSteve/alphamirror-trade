import Stripe from "stripe";
import type { Subscription, MirrorConfig, PlanId } from "./types";

type CacheEntry = { status: string; until: number };
type Cache = {
  read(key: string): Promise<CacheEntry | null>;
  write(key: string, entry: CacheEntry): Promise<void>;
};
type Verify = (id: string, row: Subscription) => Promise<string | undefined>;

export function missingSubscription(error: unknown) {
  return error instanceof Object && "code" in error && error.code === "resource_missing";
}

export function stripeVerifier(stripe: Stripe | null, cache: Cache) {
  return async (id: string) => {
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

type MainApp = { fetch(url: string): Promise<Response> };

function appPlanVerifier(app: MainApp): Verify {
  return async (_, row) => {
    try {
      const url = new URL("https://alphamirror.trade/api/subscriptions");
      url.searchParams.set("user", row.userAddress);
      const response = await app.fetch(url.href);
      if (response.status !== 200) return;
      const body = await response.json() as { subscription?: { plan?: unknown } };
      if (body?.subscription?.plan === "free") return "canceled";
      if (body?.subscription?.plan === "pro") return "active";
    } catch {
      // An unavailable plan follows the existing verification outage behavior.
      return undefined;
    }
  };
}

export function keeperVerifier(secret: string | undefined, cache: Cache, app?: MainApp) {
  if (!secret) return app && appPlanVerifier(app);
  return stripeVerifier(new Stripe(secret, {
    httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 0, timeout: 5000,
  }), cache);
}

const ownerWallets = new Set([walletKey("0x1A3Fb6EEbee78003d0140ebD4B46Fe0ebd22C45c")]);

export async function effectivePlan(row: Subscription, verify?: Verify): Promise<PlanId> {
  if (ownerWallets.has(walletKey(row.userAddress))) return "pro";
  // A paid one-time pass keeps Pro until its own expiry, whatever the subscription state.
  if (row.passExpiresAt && Date.parse(row.passExpiresAt) > Date.now()) return "pro";
  if (row.plan !== "pro") return "free";
  if (!row.expiresAt || Date.parse(row.expiresAt) > Date.now()) return "pro";
  if (!row.stripeSubscriptionId) return "free";
  if (!Number.isFinite(Date.parse(row.expiresAt))) return "pro";
  const status = await verify?.(row.stripeSubscriptionId, row);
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

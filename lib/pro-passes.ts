// One-time Pro passes (Stripe Checkout mode "payment"). A pass is enabled only when its
// Stripe price ID env var is set, so the UI and checkout never offer an unconfigured option.
// Passes are priced in USD; Stripe Checkout's dynamic payment methods decide which payment
// options (card, and stablecoins/crypto once approved in the Stripe Dashboard) to show.

export type PassBillingMode = "pass_30d" | "pass_365d";
export type BillingMode = "subscription" | PassBillingMode;

export const PASS_DAYS: Record<PassBillingMode, number> = {
  pass_30d: 30,
  pass_365d: 365,
};

const PASS_PRICE_ENV: Record<PassBillingMode, string> = {
  pass_30d: "STRIPE_PRO_PASS_30D_PRICE_ID",
  pass_365d: "STRIPE_PRO_PASS_365D_PRICE_ID",
};

export const DAY_MS = 24 * 60 * 60 * 1000;

export function isPassBillingMode(value: unknown): value is PassBillingMode {
  return value === "pass_30d" || value === "pass_365d";
}

/** Returns the configured price ID for a pass, or undefined when that pass is disabled. */
export function passPriceId(
  mode: PassBillingMode,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const value = env[PASS_PRICE_ENV[mode]]?.trim();
  return value ? value : undefined;
}

/** Safe booleans for the pricing UI; never exposes the price IDs themselves. */
export function enabledProPasses(
  env: Record<string, string | undefined> = process.env,
): Record<PassBillingMode, boolean> {
  return {
    pass_30d: Boolean(passPriceId("pass_30d", env)),
    pass_365d: Boolean(passPriceId("pass_365d", env)),
  };
}

/**
 * Resolve the pass length for a paid Checkout Session. Returns null unless the session is a
 * one-time payment created for a known pass, so unrelated one-time payments never grant Pro.
 */
export function passDaysFromSession(session: {
  mode?: string | null;
  metadata?: Record<string, string> | null;
}): number | null {
  if (session.mode !== "payment") return null;
  const mode = session.metadata?.billingMode;
  if (!isPassBillingMode(mode)) return null;
  const days = PASS_DAYS[mode];
  // The checkout route writes passDays itself; reject a mismatch rather than trusting it.
  if (session.metadata?.passDays !== undefined && session.metadata.passDays !== String(days)) {
    return null;
  }
  return days;
}

function time(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * New pass end: stack onto whatever Pro access is still running
 * (Math.max(existing expiry, existing pass expiry, now) + passDays).
 */
export function stackedPassExpiry(
  row: { plan: string; expiresAt?: string; passExpiresAt?: string } | undefined,
  passDays: number,
  now = Date.now(),
): string {
  const current = row?.plan === "pro"
    ? Math.max(time(row.expiresAt), time(row.passExpiresAt))
    : 0;
  return new Date(Math.max(current, now) + passDays * DAY_MS).toISOString();
}

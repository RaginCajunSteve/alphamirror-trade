import assert from "node:assert/strict";
// Installs offline Stripe + KV fixtures and runs the existing signed webhook cases first.
import { address, rows, stripe } from "../scripts/test-stripe-webhook.mjs";

const DAY = 24 * 60 * 60 * 1000;
rows.clear();
delete process.env.TURNSTILE_SECRET_KEY;
delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
process.env.STRIPE_PRO_PRICE_ID = "price_sub_test";
delete process.env.STRIPE_PRO_PASS_30D_PRICE_ID;
delete process.env.STRIPE_PRO_PASS_365D_PRICE_ID;
const secret = (process.env.SESSION_SECRET = crypto.randomUUID());
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
const { createSessionToken } = await import("../lib/wallet-auth.ts");
const { effectivePlan } = await import("../lib/subscription-status.ts");
const passes = await import("../lib/pro-passes.ts");
const { checkoutSessionParams, passCheckoutSessionParams } = await import("../lib/stripe-checkout.ts");
const { grantProPass, setSubscription } = await import("../lib/storage.ts");
const { POST: webhook } = await import("../app/api/stripe/webhook/route.ts");
const token = await createSessionToken(address, "evm", secret);

async function call(path, expected, body = {}, method = "POST", signed = true, user = address) {
  const route = await import("../app/api/" + path + "/route.ts");
  const url = new URL("https://example.test/api/" + path + "?user=" + user);
  const request = new Request(url, {
    method,
    headers: signed ? { cookie: "am_session=" + token } : {},
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
  request.nextUrl = url;
  const response = await route[method](request);
  assert.equal(response.status, expected, method + " " + path + " " + JSON.stringify(body));
  return response.json();
}

let created;
stripe.checkout.sessions.create = async (params) => {
  created = params;
  return { url: "https://example.test/checkout" };
};

// --- env-var gating -------------------------------------------------------------------
assert.deepEqual(passes.enabledProPasses({}), { pass_30d: false, pass_365d: false });
assert.deepEqual(
  passes.enabledProPasses({ STRIPE_PRO_PASS_30D_PRICE_ID: "price_30", STRIPE_PRO_PASS_365D_PRICE_ID: "  " }),
  { pass_30d: true, pass_365d: false },
);
let got = await call("subscriptions", 200, {}, "GET");
assert.deepEqual(got.passes, { pass_30d: false, pass_365d: false });
await call("stripe/checkout", 404, { billingMode: "pass_30d" });
await call("stripe/checkout", 404, { planType: "pass_365d" });
await call("stripe/checkout", 400, { billingMode: "lifetime" });

process.env.STRIPE_PRO_PASS_30D_PRICE_ID = "price_pass_30";
got = await call("subscriptions", 200, {}, "GET");
assert.deepEqual(got.passes, { pass_30d: true, pass_365d: false });
await call("stripe/checkout", 404, { billingMode: "pass_365d" });

// --- existing subscription checkout unchanged -----------------------------------------
await call("stripe/checkout", 200);
assert.equal(created.mode, "subscription");
assert.deepEqual(created.line_items, [{ price: "price_sub_test", quantity: 1 }]);
assert.equal(created.payment_intent_data, undefined);
assert.equal(created.payment_method_types, undefined);
await call("stripe/checkout", 200, { billingMode: "subscription" });
assert.equal(created.mode, "subscription");
const direct = checkoutSessionParams({
  priceId: "price_sub_test", userAddress: address, successUrl: "s", cancelUrl: "c",
});
assert.equal(direct.mode, "subscription");
assert.deepEqual(direct.subscription_data, { metadata: { userAddress: address } });

// --- pass checkout session params -----------------------------------------------------
await call("stripe/checkout", 401, { billingMode: "pass_30d" }, "POST", false);
await call("stripe/checkout", 403, { billingMode: "pass_30d", userAddress: "0x" + "cd".repeat(20) });
await call("stripe/checkout", 200, { billingMode: "pass_30d" });
assert.equal(created.mode, "payment");
assert.deepEqual(created.line_items, [{ price: "price_pass_30", quantity: 1 }]);
assert.equal("payment_method_types" in created, false, "dynamic payment methods only");
assert.equal(created.subscription_data, undefined);
const expectedMeta = { userAddress: address, billingMode: "pass_30d", passDays: "30" };
assert.deepEqual(created.metadata, expectedMeta);
assert.deepEqual(created.payment_intent_data, { metadata: expectedMeta });

process.env.STRIPE_PRO_PASS_365D_PRICE_ID = "price_pass_365";
await call("stripe/checkout", 200, { planType: "pass_365d" });
assert.equal(created.mode, "payment");
assert.deepEqual(created.line_items, [{ price: "price_pass_365", quantity: 1 }]);
assert.deepEqual(created.payment_intent_data.metadata, {
  userAddress: address, billingMode: "pass_365d", passDays: "365",
});
assert.equal("payment_method_types" in created, false);
const mixed = passCheckoutSessionParams({
  priceId: "p", userAddress: "SoLanaCaseSensitive111", successUrl: "s", cancelUrl: "c", billingMode: "pass_30d",
});
assert.equal(mixed.metadata.userAddress, "SoLanaCaseSensitive111");

process.env.TURNSTILE_SECRET_KEY = "turnstile_test";
await call("stripe/checkout", 403, { billingMode: "pass_30d" });
delete process.env.TURNSTILE_SECRET_KEY;

// --- pass session detection -------------------------------------------------------------
assert.equal(passes.passDaysFromSession({ mode: "payment", metadata: expectedMeta }), 30);
assert.equal(passes.passDaysFromSession({ mode: "subscription", metadata: expectedMeta }), null);
assert.equal(passes.passDaysFromSession({ mode: "payment", metadata: { userAddress: address } }), null);
assert.equal(
  passes.passDaysFromSession({ mode: "payment", metadata: { ...expectedMeta, passDays: "365" } }),
  null,
);

// --- custom expiry + stacking ------------------------------------------------------------
const now = Date.now();
assert.equal(passes.stackedPassExpiry(undefined, 30, now), new Date(now + 30 * DAY).toISOString());
const future = now + 10 * DAY;
assert.equal(
  passes.stackedPassExpiry({ plan: "pro", expiresAt: new Date(future).toISOString() }, 30, now),
  new Date(future + 30 * DAY).toISOString(),
);
assert.equal(
  passes.stackedPassExpiry({ plan: "pro", expiresAt: new Date(now - 5 * DAY).toISOString() }, 365, now),
  new Date(now + 365 * DAY).toISOString(),
);
assert.equal(
  passes.stackedPassExpiry({ plan: "free", passExpiresAt: new Date(future).toISOString() }, 30, now),
  new Date(now + 30 * DAY).toISOString(),
);

rows.clear();
const custom = new Date(now + 45 * DAY).toISOString();
await setSubscription(address, "pro", { expiresAt: custom });
assert.equal(rows.get("subscriptions.json")[0].expiresAt, custom);
await setSubscription(address, "pro");
const defaultDays = (Date.parse(rows.get("subscriptions.json")[0].expiresAt) - Date.now()) / DAY;
assert.ok(defaultDays > 29.9 && defaultDays <= 30.01, "default Pro expiry stays 30 days");

// --- webhook: pass grants, idempotency, async payments ------------------------------------
async function deliver(type, session, eventId = crypto.randomUUID()) {
  const payload = JSON.stringify({ type: "checkout.session." + type, id: eventId, data: { object: session } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
  const res = await webhook(new Request("https://example.test/api/stripe/webhook", {
    method: "POST", body: payload, headers: { "stripe-signature": signature },
  }));
  assert.equal(res.status, 200);
}
const row = () => rows.get("subscriptions.json")?.find((s) => s.userAddress === address);
const plan = async () => (await call("subscriptions", 200, {}, "GET")).subscription.plan;
const passSession = (id, mode = "pass_30d", extra = {}) => ({
  id, mode: "payment", payment_status: "paid", payment_intent: "pi_" + id,
  metadata: { userAddress: address, billingMode: mode, passDays: mode === "pass_30d" ? "30" : "365" },
  subscription: null, customer: "cus_pass", customer_details: { email: "test@example.test" },
  amount_total: 2900, ...extra,
});
const daysLeft = () => (Date.parse(row().passExpiresAt) - Date.now()) / DAY;

rows.clear();
await deliver("completed", passSession("cs_p1", "pass_30d", { payment_status: "unpaid" }));
assert.equal(row(), undefined, "unpaid pass does not grant");
await deliver("async_payment_succeeded", passSession("cs_p1"));
assert.equal(await plan(), "pro");
assert.ok(daysLeft() > 29.9 && daysLeft() <= 30.01);
assert.equal(row().stripeSubscriptionId, undefined, "passes store no subscription id");
assert.equal(row().stripeCustomerId, "cus_pass");
const firstExpiry = row().passExpiresAt;
// duplicates: same session via completed, async succeeded, and repeats
await deliver("completed", passSession("cs_p1"));
await deliver("async_payment_succeeded", passSession("cs_p1"));
await deliver("completed", passSession("cs_p1"), "evt_repeat");
assert.equal(row().passExpiresAt, firstExpiry, "duplicate deliveries must not double-extend");

// stacking a second pass adds to the remaining pass time
await deliver("completed", passSession("cs_p2", "pass_365d"));
assert.ok(daysLeft() > 394.9 && daysLeft() <= 395.01, "30 + 365 stacked");
const stacked = row().passExpiresAt;
await Promise.all([
  deliver("completed", passSession("cs_p2", "pass_365d"), "evt_c"),
  deliver("async_payment_succeeded", passSession("cs_p2", "pass_365d"), "evt_d"),
]);
assert.equal(row().passExpiresAt, stacked);

// unrelated one-time payment does not grant Pro
rows.clear();
await deliver("completed", { ...passSession("cs_other"), metadata: { userAddress: address } });
assert.equal(row(), undefined);

// failed async pass payment does not wipe an existing valid pass
rows.clear();
await deliver("completed", passSession("cs_ok"));
const kept = row().passExpiresAt;
await deliver("async_payment_failed", { ...passSession("cs_bad", "pass_30d", { payment_status: "unpaid" }), subscription: "sub_x" });
assert.equal(row().passExpiresAt, kept);
assert.equal(await plan(), "pro");

// subscription events cannot erase a paid pass
async function deliverSub(type, status) {
  const payload = JSON.stringify({
    type, id: crypto.randomUUID(),
    data: { object: { id: "sub_old", status, customer: "cus_pass", metadata: { userAddress: address } } },
  });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: webhookSecret });
  assert.equal((await webhook(new Request("https://example.test/api/stripe/webhook", {
    method: "POST", body: payload, headers: { "stripe-signature": signature },
  }))).status, 200);
}
await deliverSub("customer.subscription.deleted", "canceled");
assert.equal(row().passExpiresAt, kept);
assert.equal(await plan(), "pro", "pass survives subscription deletion");

// expired pass falls back to free
rows.set("subscriptions.json", [{ ...row(), passExpiresAt: new Date(0).toISOString(), plan: "free" }]);
assert.equal(await plan(), "free");
assert.equal(await effectivePlan({ userAddress: address, plan: "free", startedAt: "", passExpiresAt: new Date(Date.now() + DAY).toISOString() }), "pro");

// grantProPass idempotency directly
rows.clear();
assert.ok(await grantProPass(address, 30, "cs_direct"));
assert.equal(await grantProPass(address, 30, "cs_direct"), null);

// --- downgrade guard keeps an active paid pass ----------------------------------------
rows.clear();
await deliver("completed", passSession("cs_guard"));
const guarded = row().passExpiresAt;
stripe.subscriptions.update = async () => assert.fail("pass has no subscription to cancel");
const down = await call("subscriptions", 200, { plan: "free" });
assert.match(down.message, /one-time Pro pass stays active/);
assert.equal(down.subscription.plan, "pro");
assert.equal(row().passExpiresAt, guarded);
assert.equal(await plan(), "pro");

// expired pass: downgrade behaves as before
rows.set("subscriptions.json", [{ ...row(), passExpiresAt: new Date(0).toISOString() }]);
const down2 = await call("subscriptions", 200, { plan: "free" });
assert.equal(down2.message, "Downgraded to Free.");
assert.equal(await plan(), "free");

// subscription downgrade unchanged: schedules cancel_at_period_end and sets free
rows.set("subscriptions.json", [{
  userAddress: address, plan: "pro", startedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 30 * DAY).toISOString(),
  stripeSubscriptionId: "sub_live", stripeCustomerId: "cus_pass",
}]);
let cancelled;
stripe.subscriptions.retrieve = async () => ({ status: "active" });
stripe.subscriptions.update = async (...args) => { cancelled = args; };
const down3 = await call("subscriptions", 200, { plan: "free" });
assert.equal(down3.message, "Downgraded to Free.");
assert.deepEqual(cancelled, ["sub_live", { cancel_at_period_end: true }]);
assert.equal(row().plan, "free");

// subscription checkout webhook still grants Pro with its subscription id
rows.clear();
await deliver("completed", {
  id: "cs_sub", mode: "subscription", payment_status: "paid", subscription: "sub_new",
  customer: "cus_sub", metadata: { userAddress: address }, customer_details: { email: "test@example.test" },
});
assert.equal(row().plan, "pro");
assert.equal(row().stripeSubscriptionId, "sub_new");
assert.equal(row().passExpiresAt, undefined);

console.log("Stripe Pro pass tests passed");

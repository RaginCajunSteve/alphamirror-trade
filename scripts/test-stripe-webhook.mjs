import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import Stripe from "stripe";

export const rows = new Map();
globalThis.testEnv = {
  DATA_KV: {
    get: async name => structuredClone(rows.get(name)),
    put: async (name, data) => rows.set(name, JSON.parse(data)),
  },
};
globalThis.fetch = async () => { throw new Error("Network disabled"); };
const secret = process.env.STRIPE_WEBHOOK_SECRET = crypto.randomUUID();
export const stripe = globalThis.mockStripe = new Stripe(crypto.randomUUID());
stripe.customers.update = async () => ({});
globalThis.welcomes = 0;
const mocks = {
  "@opennextjs/cloudflare": "export const getCloudflareContext = () => ({env:globalThis.testEnv})",
  "@/lib/stripe": 'export const getStripe = () => globalThis.mockStripe, appBaseUrl = () => "https://example.test"',
  "@/lib/stripe-emails": `
    export const proPlanAmountUsd = () => 0, sendInvoiceReceipt = async () => {};
    export async function sendProWelcomeReceipt() { globalThis.welcomes++; return {ok:true}; }
  `,
  "@/lib/ops/storage": "export async function addOpsNotifyContact() {}",
};
registerHooks({
  resolve(name, context, next) {
    if (Object.hasOwn(mocks, name)) {
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(mocks[name]) };
    }
    if (name === "next/server") return next("next/server.js", context);
    if (name.startsWith("@/")) return next(new URL("../" + name.slice(2) + ".ts", import.meta.url).href, context);
    if (name.startsWith(".") && context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href)
        && !name.endsWith(".ts")) return next(name + ".ts", context);
    return next(name, context);
  },
});
const { POST } = await import("../app/api/stripe/webhook/route.ts");
const { plans } = await import("../lib/pricing.ts");
export const address = "0x" + "ab".repeat(20);
async function deliver(type, id, payment_status, eventId = crypto.randomUUID(), invalid = false) {
  const payload = JSON.stringify({
    type: "checkout.session." + type, id: eventId,
    data: { object: {
      id, payment_status, metadata: { userAddress: address }, subscription: "sub_" + id,
      customer: "cus_test", customer_details: { email: "test@example.test" },
    } },
  });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
  const result = await POST(new Request("https://example.test/api/stripe/webhook", {
    method: "POST", body: invalid ? payload + " " : payload, headers: { "stripe-signature": signature },
  }));
  assert.equal(result.status, invalid ? 400 : 200);
}
const plan = () => rows.get("subscriptions.json")?.[0]?.plan ?? "free";
await deliver("completed", "cs_a", "paid", "bad", true);
await deliver("completed", "cs_a", "unpaid");
assert.equal(plan(), "free");
await deliver("async_payment_succeeded", "cs_a");
assert.equal(plan(), "pro");
await deliver("async_payment_failed", "cs_other");
assert.equal(plan(), "pro");
await deliver("async_payment_failed", "cs_a");
assert.equal(plan(), "free");
await deliver("completed", "cs_b", "paid", "evt_b");
assert.equal(plan(), "pro");
await deliver("completed", "cs_b", "paid", "evt_b");
await deliver("async_payment_succeeded", "cs_b");
assert.equal(rows.get("revenue.json").totalSubscriptionUsd, 2 * plans.pro.priceUsdMonthly);
assert.equal(globalThis.welcomes, 2);
await deliver("async_payment_failed", "cs_b");
await Promise.all([
  deliver("completed", "cs_c", "no_payment_required"),
  deliver("completed", "cs_c", "no_payment_required"),
]);
assert.equal(globalThis.welcomes, 3);
assert.equal(rows.get("revenue.json").totalSubscriptionUsd, 3 * plans.pro.priceUsdMonthly);
assert.equal(plan(), "pro");
console.log("Offline Stripe webhook tests passed");

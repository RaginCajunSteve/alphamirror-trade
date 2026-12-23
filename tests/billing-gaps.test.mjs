import assert from "node:assert/strict";
// Runs the signed webhook cases and installs offline Stripe and KV fixtures.
import { address, rows, stripe } from "../scripts/test-stripe-webhook.mjs";

rows.clear();
delete process.env.TURNSTILE_SECRET_KEY;
delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
process.env.STRIPE_PRO_PRICE_ID = "price_test";
const secret = process.env.SESSION_SECRET = crypto.randomUUID();
const { createSessionToken } = await import("../lib/wallet-auth.ts");
const { effectivePlan, eligibleMirrors, keeperVerifier } = await import("../lib/subscription-status.ts");
const token = await createSessionToken(address, "evm", secret);
const other = "0x" + "cd".repeat(20);

async function call(path, expected, body = {}, method = "POST", signed = true, user = address) {
  const route = await import("../app/api/" + path + "/route.ts");
  const url = new URL("https://example.test/api/" + path + "?user=" + user);
  const request = new Request(url, {
    method, headers: signed ? { cookie: "am_session=" + token } : {},
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
  request.nextUrl = url;
  const response = await route[method](request);
  assert.equal(response.status, expected, method + " " + path);
  return response.json();
}
for (const path of ["subscriptions", "stripe/checkout", "stripe/portal"]) {
  await call(path, 401, {}, "POST", false);
  delete process.env.SESSION_SECRET;
  await call(path, 503);
  process.env.SESSION_SECRET = secret;
}
for (const path of ["subscriptions", "stripe/checkout"]) {
  await call(path, 403, { userAddress: other, plan: "free" });
}
await call("subscriptions", 403, { plan: "pro" });
await call("stripe/portal", 404);
let checkout;
stripe.checkout.sessions.create = async params => {
  checkout = params;
  return { url: "https://example.test/checkout" };
};
await call("stripe/checkout", 200);
assert.equal(checkout.metadata.userAddress, address);
assert.equal(checkout.subscription_data.metadata.userAddress, address);

const live = { alphaWallet: other, mode: "live" };
assert.match((await call("mirrors", 402, live)).error, /Live mirroring requires Pro/);
const { mirror: paper } = await call("mirrors", 200, { alphaWallet: other });
assert.equal(paper.mode, "paper");
await call("mirrors", 402, { id: paper.id, mode: "live" }, "PATCH");
const record = { userAddress: address, plan: "pro", expiresAt: new Date(0).toISOString() };
const owner = "0x1A3Fb6EEbee78003d0140ebD4B46Fe0ebd22C45c";
const expired = { ...record, stripeSubscriptionId: "sub_canceled" };
assert.equal(await effectivePlan({ userAddress: owner, plan: "free" }), "pro");
assert.equal(await effectivePlan({ ...expired, userAddress: owner.toLowerCase() }, assert.fail), "pro");
assert.equal(await effectivePlan(expired, async () => "canceled"), "free");
assert.equal(await effectivePlan({ userAddress: owner.slice(2), plan: "free" }), "free");
const ownerGet = await call("subscriptions", 200, {}, "GET", false, owner.toLowerCase());
assert.equal(ownerGet.subscription.plan, "pro");
const ownerLive = { ...live, status: "active", userAddress: owner };
assert.deepEqual(await eligibleMirrors([ownerLive, { ...ownerLive, userAddress: address }], async () => []), [ownerLive]);

rows.set("subscriptions.json", [record]);
const getPlan = async () => (await call("subscriptions", 200, {}, "GET")).subscription.plan;
assert.equal(await getPlan(), "free");
await call("mirrors", 402, live);
const batch = [paper, { ...paper, mode: "live" }];
assert.deepEqual(await eligibleMirrors(batch, async () => [record]), [paper]);
assert.deepEqual(await eligibleMirrors([paper], () => assert.fail()), [paper]);
const appCalls = [];
let reply;
const app = {
  async fetch(url) {
    appCalls.push(url);
    return reply();
  },
};
const cache = { read: async () => ({ status: "canceled", until: Date.now() + 60000 }) };
const verifyApp = keeperVerifier(undefined, cache, app);
const loadExpired = async () => [expired];
assert.deepEqual(await eligibleMirrors([ownerLive], async () => [], verifyApp), [ownerLive]);
assert.deepEqual(appCalls, []);
reply = () => Response.json({ subscription: { plan: "free" } });
assert.deepEqual(await eligibleMirrors(batch, loadExpired, verifyApp), [paper]);
assert.deepEqual(appCalls, [`https://alphamirror.trade/api/subscriptions?user=${address}`]);
reply = () => Response.json({ subscription: { plan: "pro" } });
assert.equal(await verifyApp(expired.stripeSubscriptionId, expired), "active");
assert.deepEqual(await eligibleMirrors(batch, loadExpired, verifyApp), batch);
for (reply of [
  () => { throw new Error("offline"); },
  () => Response.json({ subscription: { plan: "free" } }, { status: 500 }),
  () => new Response("invalid JSON"),
  () => Response.json({}),
]) {
  assert.equal(await verifyApp(expired.stripeSubscriptionId, expired), undefined);
  assert.deepEqual(await eligibleMirrors(batch, loadExpired, verifyApp), batch);
}
appCalls.length = 0;
const verifyStripe = keeperVerifier("sk_test_fixture", cache, app);
assert.deepEqual(await eligibleMirrors(batch, loadExpired, verifyStripe), [paper]);
assert.deepEqual(appCalls, []);

let requests = 0;
stripe.subscriptions.retrieve = async id => {
  requests++;
  if (id === "sub_missing") throw Object.assign(new Error(), { code: "resource_missing" });
  if (id === "sub_error") throw new Error("offline");
  return { status: id === "sub_test" ? "active" : id.slice(4) };
};
record.stripeSubscriptionId = "sub_missing";
record.expiresAt = new Date(Date.now() + 60000).toISOString();
assert.equal(await getPlan(), "pro");
assert.equal(requests, 0);
record.expiresAt = new Date(0).toISOString();
assert.equal(await getPlan(), "free");
await call("mirrors", 402, live);
assert.equal(requests, 1);
stripe.subscriptions.update = async () => assert.fail("unexpected cancellation");
for (const status of ["missing", "canceled"]) {
  record.stripeSubscriptionId = "sub_" + status;
  await call("subscriptions", 200, { plan: "free" });
  assert.equal(await getPlan(), "free");
  rows.set("subscriptions.json", [record]);
}
for (const status of ["unpaid", "incomplete_expired", "trialing", "past_due", "error"]) {
  record.stripeSubscriptionId = "sub_" + status;
  assert.equal(await getPlan(), ["unpaid", "incomplete_expired"].includes(status) ? "free" : "pro");
}
record.stripeSubscriptionId = "sub_test";
record.stripeCustomerId = "cus_test";
const before = requests;
assert.equal(await getPlan(), "pro");
assert.equal(await getPlan(), "pro");
assert.equal(requests, before + 1);
assert.equal(await getPlan(), "pro");
assert.deepEqual(await eligibleMirrors(batch, async () => [record]), batch);
const { mirror: { id } } = await call("mirrors", 200, live);
await call("mirrors", 200, { id, mode: "live", status: "paused" }, "PATCH");
let portal;
stripe.billingPortal.sessions.create = async params => {
  portal = params;
  return { url: "https://example.test/portal" };
};
assert.equal((await call("stripe/portal", 200)).url, "https://example.test/portal");
assert.deepEqual(portal, { customer: "cus_test", return_url: "https://example.test/pricing" });
stripe.subscriptions.update = async () => { throw new Error("offline"); };
await call("subscriptions", 502, { plan: "free" });
assert.equal(await getPlan(), "pro");
stripe.subscriptions.update = async (...args) => {
  assert.equal(await getPlan(), "pro");
  assert.deepEqual(args, ["sub_test", { cancel_at_period_end: true }]);
};
await call("subscriptions", 200, { plan: "free" });
assert.equal(await getPlan(), "free");
assert.equal(rows.get("subscriptions.json")[0].stripeSubscriptionId, "sub_test");
assert.equal(rows.get("subscriptions.json")[0].stripeCustomerId, "cus_test");
await call("mirrors", 402, { id, status: "active" }, "PUT");
await call("mirrors", 402, { ids: [id], status: "active" }, "PATCH");
console.log("Billing gaps tests passed");

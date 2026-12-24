import { readDataJson, writeDataJson } from "@/lib/data-adapter";
import { NextResponse } from "next/server";
import type Stripe from "stripe";
import { getStripe } from "@/lib/stripe";
import { applyBillingDefaultsToCustomer } from "@/lib/stripe-checkout";
import {
  proPlanAmountUsd,
  sendInvoiceReceipt,
  sendProWelcomeReceipt,
} from "@/lib/stripe-emails";
import { addOpsNotifyContact } from "@/lib/ops/storage";
import {
  getRevenueStats,
  getSubscription,
  grantProPass,
  recordRevenueDelta,
  setSubscription,
} from "@/lib/storage";
import { passDaysFromSession } from "@/lib/pro-passes";
import { plans } from "@/lib/pricing";

export const runtime = "nodejs";

// Serialize verified deliveries in this isolate while updating the shared KV list.
let pending = Promise.resolve();

async function customerEmail(
  stripe: Stripe,
  customerId: string | Stripe.Customer | Stripe.DeletedCustomer | null,
): Promise<string | null> {
  if (!customerId || typeof customerId !== "string") return null;
  const customer = await stripe.customers.retrieve(customerId);
  if (customer.deleted) return null;
  return customer.email ?? null;
}

export async function POST(request: Request) {
  try {
    return await handleStripeWebhook(request);
  } catch {
    return NextResponse.json({ error: "Webhook handler failed" }, { status: 500 });
  }
}

async function handleStripeWebhook(request: Request) {
  const stripe = getStripe();
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!stripe || !webhookSecret) {
    return NextResponse.json({ error: "Stripe webhook not configured" }, { status: 503 });
  }

  const body = await request.text();
  const signature = request.headers.get("stripe-signature");
  if (!signature) {
    return NextResponse.json({ error: "Missing stripe-signature" }, { status: 400 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, signature, webhookSecret);
  } catch {
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  const delivery = pending.then(() => processEvent(stripe, event));
  pending = delivery.then(() => undefined, () => undefined);
  return delivery;
}

async function sendCheckoutReceipts(
  stripe: Stripe,
  userAddress: string,
  customerId: string | undefined,
  sessionEmail: string | null | undefined,
) {
  if (customerId) {
    try {
      await applyBillingDefaultsToCustomer(stripe, customerId);
    } catch {
      console.error("Stripe billing defaults failed");
    }
  }
  const to = sessionEmail ?? (await customerEmail(stripe, customerId ?? null));
  if (to) {
    const mailed = await sendProWelcomeReceipt({
      to,
      walletAddress: userAddress,
      amountUsd: proPlanAmountUsd(),
    });
    if (!mailed.ok) console.error("Pro welcome email failed");
    await addOpsNotifyContact({ email: to, wallet: userAddress, source: "stripe" });
  }
}

async function processEvent(stripe: Stripe, event: Stripe.Event) {
  const key = "stripe-webhook-processed.json";
  const processed = new Set(await readDataJson<string[]>(key, []));
  const received = NextResponse.json({ received: true });
  if (processed.has(event.id)) return received;
  async function remember(...ids: string[]) {
    await writeDataJson(key, [...processed, event.id, ...ids].slice(-4096));
  }

  if (event.type === "checkout.session.async_payment_failed") {
    const { metadata, subscription, mode } = event.data.object;
    // A failed one-time pass never granted Pro, so it must not revoke existing access.
    if (mode === "payment") {
      await remember();
      return received;
    }
    const wallet = metadata?.userAddress;
    const id = typeof subscription === "string" ? subscription : subscription?.id;
    if (wallet && id && (await getSubscription(wallet)).stripeSubscriptionId === id) {
      await setSubscription(wallet, "free");
    }
    await remember();
    return received;
  }

  if (event.type === "checkout.session.completed" ||
      event.type === "checkout.session.async_payment_succeeded") {
    const session = event.data.object;
    const userAddress = session.metadata?.userAddress;
    const paid = event.type === "checkout.session.async_payment_succeeded" ||
      session.payment_status === "paid" || session.payment_status === "no_payment_required";
    if (!paid || !userAddress) {
      await remember();
      return received;
    }
    if (processed.has(session.id)) return received;

    if (session.mode === "payment") {
      const passDays = passDaysFromSession(session);
      // Other one-time payments (not a Pro pass) never grant Pro.
      if (!passDays || !userAddress) {
        await remember();
        return received;
      }
      const baseline = await getRevenueStats();
      const passCustomerId = typeof session.customer === "string"
        ? session.customer : session.customer?.id;
      // grantProPass records the session ID on the wallet row in the same write.
      const passExpiresAt = await grantProPass(userAddress, passDays, session.id, passCustomerId);
      if (!passExpiresAt) return received;
      const paidUsd = typeof session.amount_total === "number"
        ? session.amount_total / 100 : plans.pro.priceUsdMonthly;
      await recordRevenueDelta(0, paidUsd, baseline);
      await remember(session.id);
      await sendCheckoutReceipts(stripe, userAddress, passCustomerId, session.customer_details?.email);
      return received;
    }
    // The fallback revenue estimate counts Pro records, so capture it before granting.
    const baseline = await getRevenueStats();
    const customerId = typeof session.customer === "string" ? session.customer : session.customer?.id;
    await setSubscription(userAddress, "pro", {
      stripeCustomerId: customerId,
      stripeSubscriptionId: typeof session.subscription === "string"
        ? session.subscription : session.subscription?.id,
    });
    await recordRevenueDelta(0, plans.pro.priceUsdMonthly, baseline);
    await remember(session.id);

    await sendCheckoutReceipts(stripe, userAddress, customerId, session.customer_details?.email);
    return received;
  }

  if (event.type === "invoice.paid") {
    const invoice = event.data.object as Stripe.Invoice;
    if (invoice.billing_reason === "subscription_create") {
      return NextResponse.json({ received: true });
    }

    const to = invoice.customer_email ?? (await customerEmail(stripe, invoice.customer));
    if (to && invoice.amount_paid > 0) {
      await sendInvoiceReceipt({
        to,
        amountUsd: invoice.amount_paid / 100,
        invoiceNumber: invoice.number,
        periodLabel: invoice.lines?.data?.[0]?.description ?? null,
      });
    }
    await remember();
  }

  if (
    event.type === "customer.subscription.deleted" ||
    event.type === "customer.subscription.updated"
  ) {
    const sub = event.data.object as Stripe.Subscription;
    const userAddress = sub.metadata?.userAddress;
    if (!userAddress) return NextResponse.json({ received: true });

    const active =
      sub.status === "active" ||
      sub.status === "trialing" ||
      sub.status === "past_due";
    if (active && sub.cancel_at_period_end) {
      const current = await getSubscription(userAddress);
      if (current.plan === "free" && current.stripeSubscriptionId === sub.id) {
        await remember();
        return received;
      }
    }
    if (active) {
      await setSubscription(userAddress, "pro", {
        stripeCustomerId: sub.customer?.toString(),
        stripeSubscriptionId: sub.id,
      });
    } else {
      await setSubscription(userAddress, "free");
    }
    await remember();
  }

  return received;
}
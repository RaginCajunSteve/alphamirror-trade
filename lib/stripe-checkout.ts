import type Stripe from "stripe";
import {
  BILLING_CHECKOUT_AFTER_MESSAGE,
  BILLING_CHECKOUT_SUBMIT_MESSAGE,
  BILLING_INVOICE_FOOTER,
} from "@/lib/billing";
import { PASS_DAYS, type PassBillingMode } from "@/lib/pro-passes";

export function checkoutSessionParams(opts: {
  priceId: string;
  userAddress: string;
  successUrl: string;
  cancelUrl: string;
}): Stripe.Checkout.SessionCreateParams {
  const wallet = /^0x/i.test(opts.userAddress) ? opts.userAddress.toLowerCase() : opts.userAddress;

  return {
    mode: "subscription",
    line_items: [{ price: opts.priceId, quantity: 1 }],
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    billing_address_collection: "auto",
    custom_text: {
      submit: { message: BILLING_CHECKOUT_SUBMIT_MESSAGE },
      after_submit: { message: BILLING_CHECKOUT_AFTER_MESSAGE },
    },
    metadata: { userAddress: wallet },
    subscription_data: {
      metadata: { userAddress: wallet },
    },
  };
}

/**
 * One-time Pro pass Checkout (mode "payment"). No payment_method_types is set, so Stripe's
 * dynamic payment methods apply (card, plus stablecoins/crypto once enabled in the Dashboard).
 */
export function passCheckoutSessionParams(opts: {
  priceId: string;
  userAddress: string;
  successUrl: string;
  cancelUrl: string;
  billingMode: PassBillingMode;
}): Stripe.Checkout.SessionCreateParams {
  const wallet = /^0x/i.test(opts.userAddress) ? opts.userAddress.toLowerCase() : opts.userAddress;
  const metadata = {
    userAddress: wallet,
    billingMode: opts.billingMode,
    passDays: String(PASS_DAYS[opts.billingMode]),
  };

  return {
    mode: "payment",
    line_items: [{ price: opts.priceId, quantity: 1 }],
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    billing_address_collection: "auto",
    // Pass buyers get a Stripe customer so receipts and the billing portal work.
    customer_creation: "always",
    metadata,
    payment_intent_data: { metadata },
  };
}

export async function applyBillingDefaultsToCustomer(
  stripe: Stripe,
  customerId: string,
): Promise<void> {
  await stripe.customers.update(customerId, {
    invoice_settings: {
      footer: BILLING_INVOICE_FOOTER,
    },
  });
}
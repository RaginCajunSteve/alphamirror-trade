"use client";

import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { BILLING_EMAIL } from "@/lib/billing";
import type { PlanId, Subscription } from "@/lib/types";
import { TurnstileWidget } from "@/components/TurnstileWidget";

const turnstileEnabled = Boolean(process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY);

/**
 * Checkout status banner for ?checkout=success|cancel.
 * Reads the query string after mount (instead of useSearchParams) so the pricing
 * page itself can be statically prerendered and does not bail out to client rendering.
 */
export function PricingCheckoutNotice() {
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);

  useEffect(() => {
    const checkout = new URLSearchParams(window.location.search).get("checkout");
    if (checkout === "success") {
      setNotice({
        text: `Payment received — Pro activates after Stripe webhook (usually under 1 minute). Receipts & billing: ${BILLING_EMAIL}`,
        error: false,
      });
    }
    if (checkout === "cancel") {
      setNotice({ text: "Checkout cancelled.", error: true });
    }
  }, []);

  if (!notice) return null;
  return (
    <p
      role="status"
      className={`text-center text-sm ${notice.error ? "text-red-400" : "text-accent"}`}
    >
      {notice.text}
    </p>
  );
}

/** Interactive subscribe / switch controls for one plan card. */
export function PricingPlanAction({ plan }: { plan: PlanId }) {
  const { address, isConnected } = useAccount();
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const onTurnstileToken = useCallback((token: string | null) => setTurnstileToken(token), []);

  useEffect(() => {
    if (!address) return;
    fetch(`/api/subscriptions?user=${address}`)
      .then((r) => r.json())
      .then((d) => setSubscription(d.subscription));
  }, [address]);

  async function checkout(target: PlanId) {
    if (!address) return;
    setStatus("loading");
    setMessage(null);

    try {
      if (target === "pro") {
        if (turnstileEnabled && !turnstileToken) {
          throw new Error("Complete the security check before checkout.");
        }
        const stripeRes = await fetch("/api/stripe/checkout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userAddress: address, turnstileToken }),
        });
        const stripeData = await stripeRes.json();
        if (stripeRes.ok && stripeData.url) {
          window.location.href = stripeData.url;
          return;
        }
        if (stripeRes.status !== 503) {
          throw new Error(stripeData.error ?? "Stripe checkout failed");
        }
      }

      const res = await fetch("/api/subscriptions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userAddress: address, plan: target }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Checkout failed");
      setSubscription(data.subscription);
      setStatus("done");
      setMessage(
        data.message ??
          (target === "pro" ? "Pro activated (dev mode)." : "Downgraded to Free."),
      );
    } catch (err) {
      setStatus("error");
      setMessage(err instanceof Error ? err.message : "Checkout failed");
    }
  }

  const active = subscription?.plan === plan;

  return (
    <>
      {plan === "pro" && isConnected && turnstileEnabled && !active && (
        <TurnstileWidget onToken={onTurnstileToken} action="checkout" className="mt-4" />
      )}
      {isConnected ? (
        <button
          onClick={() => checkout(plan)}
          disabled={
            status === "loading" ||
            active ||
            (plan === "pro" && turnstileEnabled && !turnstileToken)
          }
          className="mt-6 w-full rounded-xl border border-border py-2.5 text-sm font-medium disabled:opacity-50 hover:border-accent/50"
        >
          {active
            ? "Current plan"
            : plan === "pro"
              ? status === "loading"
                ? "Redirecting to Stripe…"
                : turnstileEnabled && !turnstileToken
                  ? "Complete security check above"
                  : "Subscribe with Stripe"
              : "Switch to Free"}
        </button>
      ) : (
        <p className="mt-6 text-center text-sm text-muted">Connect wallet to subscribe</p>
      )}
      {message && (
        <p
          role="status"
          className={`mt-3 text-center text-sm ${status === "error" ? "text-red-400" : "text-accent"}`}
        >
          {message}
        </p>
      )}
    </>
  );
}

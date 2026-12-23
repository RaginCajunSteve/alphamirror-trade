"use client";

import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { WalletGate } from "@/components/WalletGate";
import { walletFetch } from "@/lib/wallet-auth-client";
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
  if (!isConnected || !address) {
    return <p className="mt-6 text-center text-sm text-muted">Connect wallet to subscribe</p>;
  }
  return <WalletGate address={address}><PlanButton address={address} plan={plan} /></WalletGate>;
}

function PlanButton({ address, plan }: { address: string; plan: PlanId }) {
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [message, setMessage] = useState<string | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const onTurnstileToken = useCallback((token: string | null) => setTurnstileToken(token), []);

  useEffect(() => {
    const refresh = () => walletFetch(`/api/subscriptions?user=${address}`)
      .then((r) => r.json())
      .then((d) => setSubscription(d.subscription));
    refresh();
    window.addEventListener("subscription-changed", refresh);
    return () => window.removeEventListener("subscription-changed", refresh);
  }, [address]);

  async function checkout(target: PlanId | "portal") {
    setStatus("loading");
    setMessage(null);

    try {
      if (target === "portal") {
        const res = await walletFetch("/api/stripe/portal", { method: "POST" });
        const data = await res.json();
        if (!res.ok || !data.url) throw new Error(data.error ?? "Cannot open billing portal");
        window.location.href = data.url;
        return;
      }
      if (target === "pro") {
        if (turnstileEnabled && !turnstileToken) {
          throw new Error("Complete the security check before checkout.");
        }
        const stripeRes = await walletFetch("/api/stripe/checkout", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ userAddress: address, turnstileToken }),
        });
        const stripeData = await stripeRes.json();
        if (stripeRes.ok && stripeData.url) {
          window.location.href = stripeData.url;
          return;
        }
        throw new Error(stripeData.error ?? "Stripe checkout failed");
      }

      const res = await walletFetch("/api/subscriptions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userAddress: address, plan: target }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Checkout failed");
      setSubscription(data.subscription);
      setStatus("done");
      setMessage(data.message ?? "Downgraded to Free.");
      window.dispatchEvent(new Event("subscription-changed"));
    } catch (err) {
      setStatus("error");
      setMessage(err instanceof Error ? err.message : "Checkout failed");
    }
  }

  const active = subscription?.plan === plan;

  return (
    <>
      {plan === "pro" && turnstileEnabled && !active && (
        <TurnstileWidget onToken={onTurnstileToken} action="checkout" className="mt-4" />
      )}
      {active && plan === "pro" && subscription?.stripeCustomerId ? (
        <button className="mt-6 w-full rounded-xl border border-border py-2.5 text-sm"
          disabled={status === "loading"} onClick={() => checkout("portal")}>
          Manage billing
        </button>
      ) : (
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

"use client";

import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { WalletGate } from "@/components/WalletGate";
import { walletFetch } from "@/lib/wallet-auth-client";
import { TurnstileWidget } from "@/components/TurnstileWidget";
import type { PassBillingMode } from "@/lib/pro-passes";

const turnstileEnabled = Boolean(process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY);

const PASS_LABELS: Record<PassBillingMode, string> = {
  pass_30d: "Buy 30-day Pro pass",
  pass_365d: "Buy annual Pro pass (365 days)",
};

export type PassFlags = Partial<Record<PassBillingMode, boolean>>;

/**
 * One-time Pro pass buttons. `passes` comes from the server and only enables a pass whose
 * Stripe price ID env var is set; the flags are re-checked against /api/subscriptions at
 * runtime so a statically prerendered page still reflects the current configuration.
 */
export function PricingPassActions({ passes }: { passes: PassFlags }) {
  const [flags, setFlags] = useState<PassFlags>(passes);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/subscriptions?user=passes-config")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!cancelled && d?.passes) setFlags(d.passes);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const enabled = (["pass_30d", "pass_365d"] as PassBillingMode[]).filter((m) => flags[m]);
  if (enabled.length === 0) return null;
  return <PassOptions enabled={enabled} />;
}

function PassOptions({ enabled }: { enabled: PassBillingMode[] }) {
  const { address, isConnected } = useAccount();
  return (
    <div className="mt-4 space-y-2 rounded-lg border border-border bg-surface-2 p-3">
      <p className="text-xs text-muted">
        <strong className="text-foreground">One-time Pro pass:</strong> pay once for{" "}
        {enabled.length === 2 ? "30 or 365 days" : enabled[0] === "pass_30d" ? "30 days" : "365 days"}{" "}
        of Pro with card or, where Stripe offers it, stablecoins/crypto. Passes do not auto-renew.
        Buying another pass adds its days on top of any Pro time you still have.
      </p>
      {!isConnected || !address ? (
        <p className="text-center text-sm text-muted">Connect wallet to buy a pass</p>
      ) : (
        <WalletGate address={address}>
          <PassButtons address={address} enabled={enabled} />
        </WalletGate>
      )}
    </div>
  );
}

function PassButtons({ address, enabled }: { address: string; enabled: PassBillingMode[] }) {
  const [loading, setLoading] = useState<PassBillingMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const onTurnstileToken = useCallback((token: string | null) => setTurnstileToken(token), []);

  async function buy(billingMode: PassBillingMode) {
    setError(null);
    if (turnstileEnabled && !turnstileToken) {
      setError("Complete the security check before checkout.");
      return;
    }
    setLoading(billingMode);
    try {
      const res = await walletFetch("/api/stripe/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userAddress: address, turnstileToken, billingMode }),
      });
      const data = await res.json();
      if (res.ok && data.url) {
        window.location.href = data.url;
        return;
      }
      throw new Error(data.error ?? "Stripe checkout failed");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Stripe checkout failed");
    } finally {
      setLoading(null);
    }
  }

  return (
    <>
      {turnstileEnabled && (
        <TurnstileWidget onToken={onTurnstileToken} action="checkout" className="mt-2" />
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        {enabled.map((mode) => (
          <button
            key={mode}
            onClick={() => buy(mode)}
            disabled={loading !== null || (turnstileEnabled && !turnstileToken)}
            className="w-full rounded-xl border border-border py-2.5 text-sm font-medium disabled:opacity-50 hover:border-accent/50"
          >
            {loading === mode ? "Redirecting to Stripe…" : PASS_LABELS[mode]}
          </button>
        ))}
      </div>
      {error && (
        <p role="status" className="text-center text-sm text-red-400">
          {error}
        </p>
      )}
    </>
  );
}

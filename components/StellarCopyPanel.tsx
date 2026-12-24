"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { formatAddress } from "@/lib/scoring";
import { walletFetch } from "@/lib/wallet-auth-client";
import { StellarWalletView } from "@/components/StellarWalletView";

/**
 * Stellar copy page: live read-only Horizon profile plus a paper-only mirror.
 * Stellar has no live execution path in Alpha Mirror; live mode is rejected by /api/mirrors.
 */
export function StellarCopyPanel({ alphaAddress }: { alphaAddress: string }) {
  const router = useRouter();
  const [capUsd, setCapUsd] = useState("100");
  const [busy, setBusy] = useState(false);
  const [redirecting, setRedirecting] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [needsSignIn, setNeedsSignIn] = useState(false);

  async function startStellarPaperMirror() {
    setBusy(true);
    setErr(null);
    setMsg(null);
    setNeedsSignIn(false);
    let going = false;
    try {
      const cap = Number(capUsd);
      if (!Number.isFinite(cap) || cap <= 0) throw new Error("Enter a positive per-trade USD size.");
      const res = await walletFetch("/api/mirrors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          alphaWallet: alphaAddress,
          chain: "stellar",
          mode: "paper",
          allowedChains: ["stellar"],
          perTradeCapUsd: cap,
          dailyCapUsd: Math.max(cap, cap * 4),
          userRatioPct: 100,
        }),
      });
      if (res.status === 401) {
        setNeedsSignIn(true);
        return;
      }
      const json = (await res.json().catch(() => ({}))) as { mirror?: { id: string }; error?: string };
      if (!res.ok) throw new Error(json.error ?? "Could not start the Stellar paper mirror.");
      setMsg(
        "Paper / Simulated — Stellar paper mirror " + (json.mirror?.id ?? "") + " is saved for " +
          formatAddress(alphaAddress) + ". Opening your dashboard…",
      );
      going = true;
      setRedirecting(true);
      router.push("/dashboard");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not start the Stellar paper mirror.");
    } finally {
      if (!going) setBusy(false);
    }
  }

  return (
    <div className="space-y-6" data-testid="stellar-copy-panel">
      <div className="rounded-2xl border border-accent/40 bg-surface p-6 space-y-4" data-testid="stellar-paper-panel">
        <p className="text-xs uppercase tracking-wide text-accent">Stellar paper trading</p>
        <h3 className="text-sm font-semibold">Start a Stellar paper mirror</h3>
        <p className="text-xs text-muted">
          Saves a paper-only mirror of this Stellar account to your signed-in dashboard. No funds move, no transaction is
          signed, and no private keys are used. Live Stellar execution is not available.
        </p>
        <label className="block text-xs text-muted">
          Per-trade cap (USD)
          <input
            type="number"
            min="1"
            step="1"
            value={capUsd}
            onChange={(e) => setCapUsd(e.target.value)}
            className="mt-1 block w-40 rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground"
          />
        </label>
        <button
          type="button"
          disabled={busy || redirecting}
          onClick={() => void startStellarPaperMirror()}
          className="rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-accent-foreground hover:bg-accent/90 disabled:opacity-60"
          data-testid="stellar-paper-mirror-button"
        >
          {redirecting ? "Opening dashboard…" : busy ? "Starting paper mirror…" : "Start Stellar Paper Mirror"}
        </button>
        <div className="space-y-2 empty:hidden" aria-live="polite">
          {needsSignIn && (
            <div className="rounded-lg border border-amber-400/40 bg-amber-400/5 p-3 text-xs space-y-2" data-testid="stellar-paper-signin">
              <p className="text-amber-300">
                Sign in with your wallet first. Paper mirrors are saved to your signed-in account. Connect your wallet
                (top right), then sign in and tap the button again.
              </p>
              <Link href="/dashboard" className="inline-block text-accent hover:underline">
                Connect and sign in on the dashboard →
              </Link>
            </div>
          )}
          {msg && (
            <p className="text-xs text-emerald-400">
              {msg} <Link href="/dashboard" className="text-accent hover:underline">View on dashboard →</Link>
            </p>
          )}
          {err && <p className="text-xs text-red-400" role="alert">{err}</p>}
        </div>
      </div>

      <StellarWalletView address={alphaAddress} showCopyLink={false} />
    </div>
  );
}

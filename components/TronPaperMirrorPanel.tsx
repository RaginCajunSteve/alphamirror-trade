"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { walletFetch } from "@/lib/wallet-auth-client";

export function TronPaperMirrorPanel({ alphaAddress }: { alphaAddress: string }) {
  const router = useRouter();
  const [capUsd, setCapUsd] = useState("100");
  const [busy, setBusy] = useState(false);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  async function startTronPaperMirror() {
    setBusy(true);
    setNeedsSignIn(false);
    setError(null);
    try {
      const cap = Number(capUsd);
      if (!Number.isFinite(cap * 4) || cap <= 0) throw new Error("Enter a positive per-trade USD size.");
      const res = await walletFetch("/api/mirrors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          alphaWallet: alphaAddress,
          chain: "tron",
          mode: "paper",
          allowedChains: ["tron"],
          perTradeCapUsd: cap,
          dailyCapUsd: cap * 4,
          userRatioPct: 100,
        }),
      });
      if (res.status === 401) {
        setNeedsSignIn(true);
        return;
      }
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error ?? "Could not start the TRON paper mirror.");
      setSaved(true);
      router.push("/dashboard");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the TRON paper mirror.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-2xl border border-accent/40 bg-surface p-6 space-y-4" data-testid="tron-paper-panel">
      <h2 className="text-sm font-semibold">TRON Paper Mirror</h2>
      <p className="text-xs text-muted">
        Simulate trades based on this wallet’s activity and track results on your dashboard.
        This mirror is paper-only. No funds move and no swap is signed.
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
          data-testid="tron-paper-cap"
        />
      </label>
      <button
        type="button"
        disabled={busy || saved}
        onClick={() => void startTronPaperMirror()}
        className="rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-accent-foreground hover:bg-accent/90 disabled:opacity-60"
        data-testid="tron-paper-mirror-button"
      >
        {saved ? "Opening dashboard…" : busy ? "Starting paper mirror…" : "Start TRON Paper Mirror"}
      </button>
      <div className="space-y-2 empty:hidden text-xs" aria-live="polite">
        {needsSignIn && (
          <div className="rounded-lg border border-amber-400/40 bg-amber-400/5 p-3" data-testid="tron-paper-signin">
            <p>Connect your wallet and sign in to save this paper mirror, then try again.</p>
            <Link href="/dashboard" className="text-accent hover:underline">Sign in on the dashboard →</Link>
          </div>
        )}
        {saved && <Link href="/dashboard" className="text-accent hover:underline">Mirror saved. View dashboard →</Link>}
        {error && <p className="text-red-400" role="alert">{error}</p>}
      </div>
    </section>
  );
}

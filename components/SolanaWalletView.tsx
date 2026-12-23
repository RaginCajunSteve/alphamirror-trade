"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { formatAddress } from "@/lib/scoring";

interface SolanaToken {
  mint: string;
  symbol?: string;
  name?: string;
  amount?: number;
  balance?: number;
  usdValue?: number | null;
}

interface SolanaSwap {
  signature: string;
  timestamp?: number | null;
  type?: string;
  source?: string;
  description?: string;
}

interface SolanaWalletPayload {
  address: string;
  solBalance?: number;
  solUsdValue?: number | null;
  totalUsdValue?: number | null;
  tokens?: SolanaToken[];
  recentSwaps?: SolanaSwap[];
  source?: string;
  swapsSource?: string;
  swapsUnavailable?: boolean;
  identity?: { name?: string; category?: string; type?: string } | null;
  fundedBy?: { funder?: string; funderName?: string; timestamp?: number; amount?: number } | null;
  error?: string;
}

export function SolanaWalletView({ address }: { address: string }) {
  const [data, setData] = useState<SolanaWalletPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadingLabels, setLoadingLabels] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    fetch(`/solana-wallet?address=${encodeURIComponent(address)}`)
      .then(async (res) => {
        const json = (await res.json()) as SolanaWalletPayload;
        if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
        return json;
      })
      .then((json) => {
        if (!active) return;
        setData(json);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Failed to load Solana wallet");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [address]);

  async function inspectLabels() {
    setLoadingLabels(true);
    try {
      const res = await fetch(`/solana-wallet?address=${encodeURIComponent(address)}&includeLabels=1`);
      const json = (await res.json()) as SolanaWalletPayload;
      if (res.ok) {
        setData((prev) => ({ ...(prev ?? json), identity: json.identity, fundedBy: json.fundedBy }));
      }
    } finally {
      setLoadingLabels(false);
    }
  }

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-sm text-muted">Solana wallet · Helius Parsed Events v1</p>
          <h1 className="mt-1 font-mono text-2xl font-bold">{formatAddress(address)}</h1>
          <p className="mt-1 break-all font-mono text-xs text-muted">{address}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a
            href={`https://solscan.io/account/${encodeURIComponent(address)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-xl border border-border px-4 py-2.5 text-sm text-muted hover:text-foreground"
          >
            Solscan ↗
          </a>
          <Link
            href={`/copy/${address}`}
            className="rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-accent-foreground hover:bg-accent/90"
          >
            Copy / Mirror on Solana
          </Link>
        </div>
      </div>

      {loading && (
        <div className="grid gap-4 sm:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-24 animate-pulse rounded-xl border border-border bg-surface" />
          ))}
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-200">
          Live Helius lookup returned: {error}. You can still configure a non-custodial Solana mirror on{" "}
          <Link href={`/copy/${address}`} className="underline">
            /copy/{formatAddress(address)}
          </Link>
          .
        </div>
      )}

      {data && (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="rounded-xl border border-border bg-surface p-4">
              <p className="text-xs text-muted">SOL balance</p>
              <p className="mt-1 text-2xl font-semibold text-accent">
                {typeof data.solBalance === "number" ? `${data.solBalance.toFixed(4)} SOL` : "—"}
              </p>
              {typeof data.solUsdValue === "number" && (
                <p className="mt-1 text-xs text-muted">≈ ${data.solUsdValue.toLocaleString(undefined, { maximumFractionDigits: 2 })}</p>
              )}
            </div>
            <div className="rounded-xl border border-border bg-surface p-4">
              <p className="text-xs text-muted">Portfolio value (est.)</p>
              <p className="mt-1 text-2xl font-semibold">
                {typeof data.totalUsdValue === "number"
                  ? `$${data.totalUsdValue.toLocaleString(undefined, { maximumFractionDigits: 2 })}`
                  : "—"}
              </p>
              <p className="mt-1 text-xs text-muted">Source: {data.source ?? "helius"}</p>
            </div>
            <div className="rounded-xl border border-border bg-surface p-4">
              <p className="text-xs text-muted">Recent parsed swaps</p>
              <p className="mt-1 text-2xl font-semibold">{data.recentSwaps?.length ?? 0}</p>
              <p className="mt-1 text-xs text-muted">{data.swapsSource ?? "parsed-events-v1"} · 30s edge cache</p>
            </div>
          </div>

          <div className="rounded-xl border border-border bg-surface p-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-sm font-medium">Wallet identity &amp; funding labels (opt-in)</p>
                <p className="text-xs text-muted">Fetched on demand with 1-hour edge cache to preserve Helius credits.</p>
              </div>
              <button
                type="button"
                onClick={inspectLabels}
                disabled={loadingLabels}
                className="rounded-lg border border-accent/40 px-3 py-1.5 text-xs text-accent hover:bg-accent/10 disabled:opacity-50"
              >
                {loadingLabels ? "Inspecting…" : "Inspect Entity & Funding Labels"}
              </button>
            </div>
            {(data.identity || data.fundedBy) && (
              <div className="mt-3 grid gap-3 sm:grid-cols-2 text-xs">
                <div className="rounded-lg border border-border/60 bg-surface-2 p-3">
                  <p className="text-muted">Entity identity</p>
                  <p className="mt-1 font-medium">
                    {data.identity?.name || "Unlabeled wallet"}
                    {data.identity?.category ? ` (${data.identity.category})` : ""}
                  </p>
                </div>
                <div className="rounded-lg border border-border/60 bg-surface-2 p-3">
                  <p className="text-muted">Original funder</p>
                  <p className="mt-1 font-mono">
                    {data.fundedBy?.funderName || (data.fundedBy?.funder ? formatAddress(data.fundedBy.funder) : "Not found")}
                  </p>
                </div>
              </div>
            )}
          </div>

          {Array.isArray(data.tokens) && data.tokens.length > 0 && (
            <div className="rounded-xl border border-border bg-surface p-4">
              <h2 className="text-sm font-medium">SPL Token Holdings ({data.tokens.length})</h2>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-border text-muted">
                    <tr>
                      <th className="py-2 pr-4">Token</th>
                      <th className="py-2 pr-4">Mint</th>
                      <th className="py-2 pr-4">Balance</th>
                      <th className="py-2">Est. USD</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/40">
                    {data.tokens.slice(0, 15).map((t) => (
                      <tr key={t.mint}>
                        <td className="py-2 pr-4 font-medium">{t.symbol || t.name || "SPL"}</td>
                        <td className="py-2 pr-4 font-mono text-muted">{formatAddress(t.mint)}</td>
                        <td className="py-2 pr-4">{typeof t.balance === "number" ? t.balance.toLocaleString(undefined, { maximumFractionDigits: 4 }) : typeof t.amount === "number" ? t.amount.toLocaleString(undefined, { maximumFractionDigits: 4 }) : "—"}</td>
                        <td className="py-2">{typeof t.usdValue === "number" ? `$${t.usdValue.toLocaleString(undefined, { maximumFractionDigits: 2 })}` : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="rounded-xl border border-border bg-surface p-4">
            <h2 className="text-sm font-medium">Recent Swaps (Helius Parsed Events v1)</h2>
            {data.recentSwaps && data.recentSwaps.length > 0 ? (
              <ul className="mt-3 divide-y divide-border/40 text-xs">
                {data.recentSwaps.slice(0, 15).map((s) => (
                  <li key={s.signature} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                    <div className="space-y-0.5">
                      <p className="font-medium text-foreground">{s.description || s.type || "Solana Swap"}</p>
                      <p className="text-muted">
                        {s.source ? `${s.source} · ` : ""}
                        {s.timestamp ? new Date(s.timestamp * 1000).toLocaleString() : ""}
                      </p>
                    </div>
                    <a
                      href={`https://solscan.io/tx/${encodeURIComponent(s.signature)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="font-mono text-accent hover:underline"
                    >
                      {s.signature.slice(0, 10)}… ↗
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-xs text-muted">
                {data.swapsUnavailable ? "Parsed swaps temporarily unavailable." : "No recent parsed swaps found for this wallet."}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}

"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { formatAddress } from "@/lib/scoring";

interface TronToken {
  address: string;
  symbol: string;
  name: string;
  amount: number;
  usdValue: number | null;
}

interface TronActivityItem {
  txId: string;
  explorerUrl: string | null;
  timestamp: number | null;
  symbol: string;
  tokenAddress: string;
  amount: number;
  direction: "IN" | "OUT";
  counterparty: string;
  venue: string;
}

interface TronWalletPayload {
  address: string;
  explorerUrl: string;
  trxBalance: number;
  trxUsdPrice: number;
  trxUsdValue: number;
  totalKnownUsdValue: number;
  resources: {
    bandwidthUsed: number;
    bandwidthLimit: number;
    energyUsed: number;
    energyLimit: number;
  };
  tokens: TronToken[];
  recentActivity: TronActivityItem[];
  provider: string;
  highThroughput: boolean;
  fetchedAt: string;
  error?: string;
}

export function TronWalletView({ address }: { address: string }) {
  const [data, setData] = useState<TronWalletPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    fetch(`/api/tron-wallet?address=${encodeURIComponent(address)}`)
      .then(async (res) => {
        const json = (await res.json()) as TronWalletPayload;
        if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
        return json;
      })
      .then((json) => {
        if (!active) return;
        setData(json);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Failed to load TRON wallet");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [address]);

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-sm text-muted">TRON wallet · Live TronGrid Account Profile</p>
          <h1 className="mt-1 font-mono text-2xl font-bold">{formatAddress(address)}</h1>
          <p className="mt-1 break-all font-mono text-xs text-muted">{address}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a
            href={`https://tronscan.org/#/address/${encodeURIComponent(address)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-xl border border-border px-4 py-2.5 text-sm text-muted hover:text-foreground"
          >
            TronScan ↗
          </a>
          <Link
            href={`/copy/${address}`}
            className="rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-accent-foreground hover:bg-accent/90"
          >
            Copy via SunSwap
          </Link>
        </div>
      </div>

      {loading && (
        <div className="rounded-2xl border border-border bg-surface p-6 text-sm text-muted">
          Loading live TRON balances, Energy/Bandwidth resources, and recent SunSwap/TRC-20 activity…
        </div>
      )}

      {error && (
        <div className="rounded-2xl border border-red-500/30 bg-red-500/10 p-5 text-sm text-red-300">
          {error}
        </div>
      )}

      {data && (
        <>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-border bg-surface p-4">
              <p className="text-xs text-muted">TRX Balance</p>
              <p className="mt-1 text-xl font-semibold text-accent">
                {data.trxBalance.toLocaleString(undefined, { maximumFractionDigits: 4 })} TRX
              </p>
              <p className="mt-1 text-xs text-muted">
                ≈ ${data.trxUsdValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (@ ${data.trxUsdPrice.toFixed(4)})
              </p>
            </div>
            <div className="rounded-xl border border-border bg-surface p-4">
              <p className="text-xs text-muted">Known Portfolio Value</p>
              <p className="mt-1 text-xl font-semibold">
                ${data.totalKnownUsdValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </p>
              <p className="mt-1 text-xs text-muted">{data.tokens.length} TRC-20 holdings shown</p>
            </div>
            <div className="rounded-xl border border-border bg-surface p-4">
              <p className="text-xs text-muted">Energy (TVM)</p>
              <p className="mt-1 text-xl font-semibold">
                {data.resources.energyLimit.toLocaleString()}
              </p>
              <p className="mt-1 text-xs text-muted">
                Used: {data.resources.energyUsed.toLocaleString()}
              </p>
            </div>
            <div className="rounded-xl border border-border bg-surface p-4">
              <p className="text-xs text-muted">Bandwidth</p>
              <p className="mt-1 text-xl font-semibold">
                {data.resources.bandwidthLimit.toLocaleString()}
              </p>
              <p className="mt-1 text-xs text-muted">
                Used: {data.resources.bandwidthUsed.toLocaleString()} · {data.highThroughput ? "TronGrid Pro API" : "Public TronGrid"}
              </p>
            </div>
          </div>

          <section className="rounded-2xl border border-border bg-surface p-5">
            <h2 className="text-base font-semibold">Top TRC-20 Holdings</h2>
            {data.tokens.length === 0 ? (
              <p className="mt-3 text-sm text-muted">No TRC-20 token balances reported for this account.</p>
            ) : (
              <div className="mt-4 overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-border text-xs text-muted">
                    <tr>
                      <th className="pb-2 pr-4">Token</th>
                      <th className="pb-2 pr-4">Contract</th>
                      <th className="pb-2 pr-4 text-right">Balance</th>
                      <th className="pb-2 text-right">Est. USD</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border/60">
                    {data.tokens.map((t) => (
                      <tr key={t.address}>
                        <td className="py-2.5 pr-4 font-medium">{t.symbol}</td>
                        <td className="py-2.5 pr-4 font-mono text-xs text-muted">{formatAddress(t.address)}</td>
                        <td className="py-2.5 pr-4 text-right font-mono">
                          {t.amount.toLocaleString(undefined, { maximumFractionDigits: 4 })}
                        </td>
                        <td className="py-2.5 text-right font-mono text-muted">
                          {t.usdValue !== null ? `$${t.usdValue.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="rounded-2xl border border-border bg-surface p-5">
            <h2 className="text-base font-semibold">Recent SunSwap &amp; TRC-20 Activity</h2>
            {data.recentActivity.length === 0 ? (
              <p className="mt-3 text-sm text-muted">No recent confirmed TRC-20 transfers found.</p>
            ) : (
              <div className="mt-4 space-y-2">
                {data.recentActivity.map((tx) => (
                  <div
                    key={`${tx.txId}-${tx.symbol}-${tx.direction}`}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 px-4 py-3 text-sm"
                  >
                    <div className="flex items-center gap-3">
                      <span
                        className={`rounded-md px-2 py-0.5 text-xs font-semibold ${
                          tx.direction === "IN"
                            ? "bg-emerald-500/15 text-emerald-300"
                            : "bg-amber-500/15 text-amber-300"
                        }`}
                      >
                        {tx.direction}
                      </span>
                      <div>
                        <p className="font-medium">
                          {tx.amount.toLocaleString(undefined, { maximumFractionDigits: 4 })} {tx.symbol}
                        </p>
                        <p className="text-xs text-muted">
                          {tx.venue} · {formatAddress(tx.counterparty)}
                        </p>
                      </div>
                    </div>
                    <div className="text-right text-xs text-muted">
                      {tx.timestamp ? new Date(tx.timestamp).toLocaleString() : "Confirmed"}
                      {tx.explorerUrl && (
                        <div>
                          <a
                            href={tx.explorerUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex min-h-6 min-w-6 items-center justify-end text-accent hover:underline"
                          >
                            View tx ↗
                          </a>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

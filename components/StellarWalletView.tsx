"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { formatAddress } from "@/lib/scoring";
import type { StellarWalletSnapshot } from "@/lib/stellar";

function fmt(n: number, digits = 4): string {
  return n.toLocaleString(undefined, { maximumFractionDigits: digits });
}

export function StellarWalletView({ address, showCopyLink = true }: { address: string; showCopyLink?: boolean }) {
  const [data, setData] = useState<StellarWalletSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    fetch(`/api/stellar-wallet?address=${encodeURIComponent(address)}`)
      .then(async (res) => {
        const json = (await res.json()) as StellarWalletSnapshot & { error?: string };
        if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
        return json;
      })
      .then((json) => {
        if (active) setData(json);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : "Failed to load Stellar wallet");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [address]);

  return (
    <div className="space-y-8" data-testid="stellar-wallet-view">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-sm text-muted">
            <span className="mr-2 rounded-md border border-border px-2 py-0.5 text-xs">Stellar · XLM</span>
            Live Horizon account profile (read-only)
          </p>
          <h1 className="mt-1 font-mono text-2xl font-bold">{formatAddress(address)}</h1>
          <p className="mt-1 break-all font-mono text-xs text-muted">{address}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <a
            href={`https://stellar.expert/explorer/public/account/${encodeURIComponent(address)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-xl border border-border px-4 py-2.5 text-sm text-muted hover:text-foreground"
          >
            StellarExpert ↗
          </a>
          {showCopyLink && (
            <Link
              href={`/copy/${address}`}
              className="rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-accent-foreground hover:bg-accent/90"
            >
              View Stellar copy page
            </Link>
          )}
        </div>
      </div>

      {loading && (
        <div className="rounded-2xl border border-border bg-surface p-6 text-sm text-muted">
          Loading live Stellar balances, trustlines, payments, and SDEX trades…
        </div>
      )}

      {error && (
        <div className="rounded-2xl border border-red-500/30 bg-red-500/10 p-5 text-sm text-red-300">{error}</div>
      )}

      {data && !data.exists && (
        <div className="rounded-2xl border border-amber-400/30 bg-amber-400/5 p-5 text-sm text-amber-200">
          This G… address is a valid Stellar account ID but is not funded on Stellar mainnet yet.
        </div>
      )}

      {data && data.exists && (
        <>
          {data.warnings.length > 0 && (
            <p className="rounded-lg border border-amber-400/30 bg-amber-400/5 px-3 py-2 text-xs text-amber-200">
              {data.warnings.join(" ")}
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-border bg-surface p-4">
              <p className="text-xs text-muted">XLM balance</p>
              <p className="mt-1 text-xl font-semibold text-accent">{fmt(data.xlmBalance)} XLM</p>
              <p className="mt-1 text-xs text-muted">{fmt(data.xlmAvailable)} XLM spendable</p>
            </div>
            <div className="rounded-xl border border-border bg-surface p-4">
              <p className="text-xs text-muted">Minimum reserve</p>
              <p className="mt-1 text-xl font-semibold">{fmt(data.minimumBalanceXlm, 1)} XLM</p>
              <p className="mt-1 text-xs text-muted">{data.subentryCount} subentries · 0.5 XLM base reserve</p>
            </div>
            <div className="rounded-xl border border-border bg-surface p-4">
              <p className="text-xs text-muted">Trustlines / pool shares</p>
              <p className="mt-1 text-xl font-semibold">{data.trustlineCount}</p>
              <p className="mt-1 text-xs text-muted">{data.homeDomain ? `Home domain: ${data.homeDomain}` : "No home domain"}</p>
            </div>
            <div className="rounded-xl border border-border bg-surface p-4">
              <p className="text-xs text-muted">Recent SDEX / pool trades</p>
              <p className="mt-1 text-xl font-semibold">{data.tradeCountObserved > 0 ? data.tradeCountObserved : "—"}</p>
              <p className="mt-1 text-xs text-muted">Observed in latest Horizon page</p>
            </div>
          </div>

          <section className="rounded-2xl border border-border bg-surface p-5">
            <h2 className="text-base font-semibold">Balances &amp; trustlines</h2>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-border text-xs text-muted">
                  <tr>
                    <th className="pb-2 pr-4">Asset</th>
                    <th className="pb-2 pr-4">Issuer</th>
                    <th className="pb-2 text-right">Balance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/60">
                  {data.balances.map((b, i) => (
                    <tr key={`${b.code}-${b.issuer ?? i}`}>
                      <td className="py-2.5 pr-4 font-medium">
                        {b.code}
                        {b.canonical === "USDC" && (
                          <span className="ml-2 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">Circle USDC</span>
                        )}
                        {b.authorized === false && <span className="ml-2 text-[10px] text-amber-300">not authorized</span>}
                      </td>
                      <td className="py-2.5 pr-4 font-mono text-xs text-muted">
                        {b.issuer ? (
                          b.explorerUrl ? (
                            <a href={b.explorerUrl} target="_blank" rel="noopener noreferrer" className="hover:underline">
                              {formatAddress(b.issuer)}
                            </a>
                          ) : (
                            formatAddress(b.issuer)
                          )
                        ) : (
                          "—"
                        )}
                      </td>
                      <td className="py-2.5 text-right font-mono">{fmt(b.balance, 7)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section className="rounded-2xl border border-border bg-surface p-5">
            <h2 className="text-base font-semibold">Recent SDEX &amp; liquidity-pool trades</h2>
            {data.trades.length === 0 ? (
              <p className="mt-3 text-sm text-muted">No recent trades found for this account.</p>
            ) : (
              <div className="mt-4 space-y-2">
                {data.trades.map((t) => (
                  <div key={t.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 px-4 py-3 text-sm">
                    <div>
                      <p className="font-medium">
                        Sold {fmt(t.soldAmount, 7)} {t.soldAsset} → bought {fmt(t.boughtAmount, 7)} {t.boughtAsset}
                      </p>
                      <p className="text-xs text-muted">
                        {t.venue} · {t.role}
                      </p>
                    </div>
                    <p className="text-xs text-muted">{t.timestamp ? new Date(t.timestamp).toLocaleString() : ""}</p>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="rounded-2xl border border-border bg-surface p-5">
            <h2 className="text-base font-semibold">Recent payments &amp; path payments</h2>
            {data.payments.length === 0 ? (
              <p className="mt-3 text-sm text-muted">No recent payments found for this account.</p>
            ) : (
              <div className="mt-4 space-y-2">
                {data.payments.map((p) => (
                  <div key={`${p.id}-${p.type}`} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 px-4 py-3 text-sm">
                    <div className="flex items-center gap-3">
                      <span
                        className={`rounded-md px-2 py-0.5 text-xs font-semibold ${
                          p.direction === "IN" ? "bg-emerald-500/15 text-emerald-300" : "bg-amber-500/15 text-amber-300"
                        }`}
                      >
                        {p.direction}
                      </span>
                      <div>
                        <p className="font-medium">
                          {fmt(p.amount, 7)} {p.asset}
                          {p.isSwap && p.sourceAmount != null && p.sourceAsset ? (
                            <span className="text-muted"> (path payment from {fmt(p.sourceAmount, 7)} {p.sourceAsset})</span>
                          ) : null}
                        </p>
                        <p className="text-xs text-muted">
                          {p.type.replace(/_/g, " ")}
                          {p.counterparty ? ` · ${formatAddress(p.counterparty)}` : ""}
                        </p>
                      </div>
                    </div>
                    <div className="text-right text-xs text-muted">
                      {p.timestamp ? new Date(p.timestamp).toLocaleString() : ""}
                      {p.explorerUrl && (
                        <div>
                          <a href={p.explorerUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-6 min-w-6 items-center justify-end text-accent hover:underline">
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

"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { formatAddress } from "@/lib/scoring";
import {
  preflightXrplOffer,
  quoteFromBookOffers,
  type BookOffer,
} from "@/lib/xrpl-dex-quote";

interface XrplPair {
  id: string;
  label: string;
  side: "sell_xrp" | "buy_xrp";
  currency: string;
  currencyLabel: string;
  issuer: string;
}

const XRPL_PAIRS: XrplPair[] = [
  {
    id: "xrp-rlusd",
    label: "XRP → RLUSD (Ripple)",
    side: "sell_xrp",
    currency: "524C555344000000000000000000000000000000",
    currencyLabel: "RLUSD",
    issuer: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De",
  },
  {
    id: "xrp-usd-bitstamp",
    label: "XRP → USD (Bitstamp)",
    side: "sell_xrp",
    currency: "USD",
    currencyLabel: "USD",
    issuer: "rvYAfWj5gh67oV6fW32ZzP3Aw4Eubs59B",
  },
  {
    id: "xrp-usdc",
    label: "XRP → USDC (Circle)",
    side: "sell_xrp",
    currency: "5553444300000000000000000000000000000000",
    currencyLabel: "USDC",
    issuer: "rGm7WCVp9gb4jZHWTEtGUr4dd74z2XuWhE",
  },
  {
    id: "rlusd-xrp",
    label: "RLUSD → XRP",
    side: "buy_xrp",
    currency: "524C555344000000000000000000000000000000",
    currencyLabel: "RLUSD",
    issuer: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De",
  },
];

const XRPL_PUBLIC_RPCS = ["https://xrplcluster.com", "https://s1.ripple.com:51234"];

interface QueuedXrplSignal {
  id?: string;
  alphaWallet: string;
  chain: string;
  txHash?: string;
  txType?: string;
  ledgerSeq?: number;
  detail?: string;
  timestamp?: string;
  status?: string;
}

interface XrplQuoteState {
  rate: number;
  estimatedOut: number;
  minOut: number;
  source: "book_offers" | "amm_info";
  offerCount: number;
  ammPoolNote?: string;
  fundedDepthIn?: number;
  unfundedOffers?: number;
}

async function queryXrplRpc(method: string, params: Record<string, unknown>) {
  let lastErr: unknown = null;
  for (const url of XRPL_PUBLIC_RPCS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method, params: [params] }),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { result?: Record<string, unknown> };
      if (json.result && json.result.status !== "error") return json.result;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("XRPL public RPC unavailable");
}

function parseXrplAmountValue(amt: unknown): number {
  if (typeof amt === "string") return Number(amt) / 1_000_000;
  if (amt && typeof amt === "object" && "value" in amt) {
    return Number((amt as { value: string }).value);
  }
  return 0;
}

export function XrplCopyPanel({ alphaAddress }: { alphaAddress: string }) {
  const [connectedWallet, setConnectedWallet] = useState<{ provider: "crossmark" | "gemwallet" | "xaman"; address: string } | null>(null);
  const [pairId, setPairId] = useState<string>(XRPL_PAIRS[0].id);
  const [amountIn, setAmountIn] = useState<string>("25");
  const [slippagePct, setSlippagePct] = useState<number>(1);
  const [quote, setQuote] = useState<XrplQuoteState | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [signals, setSignals] = useState<QueuedXrplSignal[]>([]);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showXamanPanel, setShowXamanPanel] = useState(false);

  const pair = useMemo(() => XRPL_PAIRS.find((p) => p.id === pairId) ?? XRPL_PAIRS[0], [pairId]);

  useEffect(() => {
    let active = true;
    fetch("/api/mirror-queue")
      .then((r) => (r.ok ? r.json() : null))
      .then((payload: { signals?: QueuedXrplSignal[] } | null) => {
        if (!active || !payload?.signals) return;
        const xrplOnly = payload.signals.filter((s) => s.chain === "xrpl");
        const matching = xrplOnly.filter((s) => s.alphaWallet === alphaAddress);
        setSignals((matching.length > 0 ? matching : xrplOnly).slice(0, 8));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [alphaAddress]);

  async function fetchLiveXrplQuote() {
    setQuoteLoading(true);
    setErrorMsg(null);
    try {
      const amtNum = Number(amountIn);
      if (!Number.isFinite(amtNum) || amtNum <= 0) throw new Error("Enter a positive amount");

      const takerGets =
        pair.side === "sell_xrp"
          ? { currency: pair.currency, issuer: pair.issuer }
          : { currency: "XRP" };
      const takerPays =
        pair.side === "sell_xrp"
          ? { currency: "XRP" }
          : { currency: pair.currency, issuer: pair.issuer };

      const [bookRes, ammRes] = await Promise.allSettled([
        queryXrplRpc("book_offers", { taker_gets: takerGets, taker_pays: takerPays, limit: 5 }),
        queryXrplRpc("amm_info", {
          asset: { currency: "XRP" },
          asset2: { currency: pair.currency, issuer: pair.issuer },
        }),
      ]);

      let rate = 0;
      let offerCount = 0;
      let source: "book_offers" | "amm_info" = "book_offers";
      let ammPoolNote: string | undefined;

      if (ammRes.status === "fulfilled" && ammRes.value?.amm) {
        const amm = ammRes.value.amm as { amount?: unknown; amount2?: unknown; trading_fee?: number };
        const xrpPool = parseXrplAmountValue(amm.amount);
        const iouPool = parseXrplAmountValue(amm.amount2);
        if (xrpPool > 0 && iouPool > 0) {
          ammPoolNote = `AMM pool: ${Math.round(xrpPool).toLocaleString()} XRP / ${Math.round(iouPool).toLocaleString()} ${pair.currencyLabel}`;
          if (rate <= 0) {
            rate = pair.side === "sell_xrp" ? iouPool / xrpPool : xrpPool / iouPool;
            source = "amm_info";
          }
        }
      }

      let fundedDepthIn: number | undefined;
      let unfundedOffers = 0;
      if (bookRes.status === "fulfilled" && Array.isArray(bookRes.value?.offers)) {
        // Official XRPL Trading skill (trading.md 3.0): ignore offers whose funded size is 0.
        const offers = bookRes.value.offers as BookOffer[];
        const bookQuote = quoteFromBookOffers(offers);
        if (bookQuote) {
          rate = bookQuote.rate;
          source = "book_offers";
          offerCount = bookQuote.liveOffers;
          fundedDepthIn = bookQuote.fundedDepthIn;
          unfundedOffers = bookQuote.unfundedOffers;
        } else {
          offerCount = 0;
          unfundedOffers = offers.length;
        }
      }

      if (!Number.isFinite(rate) || rate <= 0) {
        throw new Error("No active XRPL orderbook or AMM liquidity found for this pair");
      }

      const estimatedOut = amtNum * rate;
      const minOut = estimatedOut * (1 - slippagePct / 100);
      setQuote({ rate, estimatedOut, minOut, source, offerCount, ammPoolNote, fundedDepthIn, unfundedOffers });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to quote XRPL orderbook/AMM");
    } finally {
      setQuoteLoading(false);
    }
  }

  const unsignedOfferTx = useMemo(() => {
    const amtNum = Number(amountIn);
    const validAmt = Number.isFinite(amtNum) && amtNum > 0 ? amtNum : 10;
    const minOut = quote ? quote.minOut : validAmt * (pair.side === "sell_xrp" ? 2.0 : 0.45);
    const account = connectedWallet?.address || "rYOUR_XRPL_ACCOUNT_ADDRESS";

    // tfImmediateOrCancel (0x00020000 = 131072) protects against resting stale limit orders
    if (pair.side === "sell_xrp") {
      return {
        TransactionType: "OfferCreate",
        Account: account,
        Flags: 131072,
        TakerGets: String(Math.round(validAmt * 1_000_000)),
        TakerPays: {
          currency: pair.currency,
          issuer: pair.issuer,
          value: minOut.toFixed(6),
        },
        Memos: [
          {
            Memo: {
              MemoData: Array.from(new TextEncoder().encode(`alphamirror:${alphaAddress}`))
                .map((b) => b.toString(16).padStart(2, "0"))
                .join("")
                .toUpperCase(),
            },
          },
        ],
      };
    }
    return {
      TransactionType: "OfferCreate",
      Account: account,
      Flags: 131072,
      TakerGets: {
        currency: pair.currency,
        issuer: pair.issuer,
        value: validAmt.toFixed(6),
      },
      TakerPays: String(Math.round(minOut * 1_000_000)),
      Memos: [
        {
          Memo: {
            MemoData: Array.from(new TextEncoder().encode(`alphamirror:${alphaAddress}`))
              .map((b) => b.toString(16).padStart(2, "0"))
              .join("")
              .toUpperCase(),
          },
        },
      ],
    };
  }, [amountIn, quote, pair, connectedWallet, alphaAddress]);

  async function connectCrossmark() {
    setErrorMsg(null);
    setStatusMsg(null);
    const w = window as unknown as {
      xrpl?: { crossmark?: { async?: { signInAndWait?: () => Promise<{ response?: { data?: { address?: string } } }> } } };
    };
    const sdk = w.xrpl?.crossmark?.async;
    if (!sdk?.signInAndWait) {
      setErrorMsg("Crossmark browser extension not detected. Install Crossmark or use GemWallet / Xaman.");
      return;
    }
    try {
      const res = await sdk.signInAndWait();
      const addr = res?.response?.data?.address;
      if (!addr) throw new Error("Crossmark did not return an XRPL address");
      setConnectedWallet({ provider: "crossmark", address: addr });
      setStatusMsg(`Connected Crossmark: ${formatAddress(addr)}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Crossmark connection failed");
    }
  }

  async function connectGemWallet() {
    setErrorMsg(null);
    setStatusMsg(null);
    const w = window as unknown as {
      gemWallet?: { getAddress?: () => Promise<{ result?: { address?: string } }> };
    };
    if (!w.gemWallet?.getAddress) {
      setErrorMsg("GemWallet browser extension not detected. Install GemWallet or use Crossmark / Xaman.");
      return;
    }
    try {
      const res = await w.gemWallet.getAddress();
      const addr = res?.result?.address;
      if (!addr) throw new Error("GemWallet did not return an XRPL address");
      setConnectedWallet({ provider: "gemwallet", address: addr });
      setStatusMsg(`Connected GemWallet: ${formatAddress(addr)}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "GemWallet connection failed");
    }
  }

  async function signWithConnectedXrplWallet() {
    setErrorMsg(null);
    setStatusMsg(null);
    if (!connectedWallet) {
      setShowXamanPanel(true);
      setStatusMsg("Connect Crossmark or GemWallet above, or sign the unsigned payload in Xaman (Xumm).");
      return;
    }
    setBusy(true);
    try {
      const problems = await runXrplPreflight(connectedWallet.address);
      if (problems.length > 0) {
        setErrorMsg("Pre-flight check failed: " + problems.join(" "));
        return;
      }
      if (connectedWallet.provider === "crossmark") {
        const w = window as unknown as {
          xrpl?: { crossmark?: { async?: { signAndSubmitAndWait?: (tx: unknown) => Promise<{ response?: { data?: { resp?: { result?: { hash?: string } } } } }> } } };
        };
        const res = await w.xrpl?.crossmark?.async?.signAndSubmitAndWait?.(unsignedOfferTx);
        const hash = res?.response?.data?.resp?.result?.hash;
        setStatusMsg(hash ? `Signed & submitted via Crossmark: ${hash}` : "Submitted via Crossmark.");
      } else if (connectedWallet.provider === "gemwallet") {
        const w = window as unknown as {
          gemWallet?: { submitTransaction?: (arg: { transaction: unknown }) => Promise<{ result?: { hash?: string } }> };
        };
        const res = await w.gemWallet?.submitTransaction?.({ transaction: unsignedOfferTx });
        const hash = res?.result?.hash;
        setStatusMsg(hash ? `Signed & submitted via GemWallet: ${hash}` : "Submitted via GemWallet.");
      } else {
        setShowXamanPanel(true);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "XRPL signing cancelled or failed");
    } finally {
      setBusy(false);
    }
  }

  async function runXrplPreflight(account: string): Promise<string[]> {
    // Guardrails from the official XRPL Trading skill: trust line, reserve, then simulate.
    try {
      const [info, lines, server] = await Promise.all([
        queryXrplRpc("account_info", { account, ledger_index: "validated" }),
        queryXrplRpc("account_lines", { account, ledger_index: "validated", limit: 400 }),
        queryXrplRpc("server_info", {}),
      ]);
      const acct = info?.account_data as { Balance?: string; OwnerCount?: number } | undefined;
      if (!acct) return ["Could not read your XRPL account " + account + "."];
      const vl = ((server?.info as { validated_ledger?: { reserve_base_xrp?: number; reserve_inc_xrp?: number } } | undefined)?.validated_ledger ?? {});
      const amtNum = Number(amountIn);
      const check = preflightXrplOffer({
        side: pair.side,
        amountIn: Number.isFinite(amtNum) && amtNum > 0 ? amtNum : 0,
        currencyLabel: pair.currencyLabel,
        xrpBalanceDrops: Number(acct.Balance ?? 0),
        ownerCount: Number(acct.OwnerCount ?? 0),
        reserveBaseXrp: Number(vl.reserve_base_xrp ?? 1),
        reserveIncXrp: Number(vl.reserve_inc_xrp ?? 0.2),
        lines: (lines?.lines ?? []) as Array<{ currency: string; account: string; balance: string }>,
        currency: pair.currency,
        issuer: pair.issuer,
      });
      const problems = [...check.problems];
      try {
        const sim = await queryXrplRpc("simulate", { tx_json: { ...unsignedOfferTx, Account: account } });
        const code = sim?.engine_result as string | undefined;
        if (code && code !== "tesSUCCESS") {
          problems.push("Ledger simulation returned " + code + (sim?.engine_result_message ? " (" + sim.engine_result_message + ")" : "") + ".");
        }
      } catch {
        // simulate unsupported by the public node: rely on the balance/trust-line checks above.
      }
      return problems;
    } catch (err) {
      return ["Could not run XRPL pre-flight checks: " + (err instanceof Error ? err.message : "RPC error") + "."];
    }
  }

  // The old Xaman detect/xapp path returned 404; the Xaman site root is the live download/open page.
  const xamanDeepLink = "https://xaman.app/";

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-border bg-surface p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-xs uppercase tracking-wide text-accent">Non-custodial XRPL DEX copy &amp; signing</p>
            <h2 className="mt-1 text-lg font-semibold">Sign XRPL mirrors natively with Crossmark, GemWallet, or Xaman</h2>
          </div>
          {connectedWallet && (
            <span className="rounded-lg border border-accent/40 bg-accent/10 px-3 py-1.5 font-mono text-xs text-accent">
              {connectedWallet.provider}: {formatAddress(connectedWallet.address)}
            </span>
          )}
        </div>

        <p className="text-xs text-muted">
          XRPL uses native ledger transactions (<code className="font-mono">OfferCreate</code> / <code className="font-mono">Payment</code>), not EVM smart contracts. Connect your XRPL wallet below to preview live <code className="font-mono">book_offers</code> / <code className="font-mono">amm_info</code> quotes and sign client-side. AlphaMirror never holds your XRPL seed or keys.
        </p>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={connectCrossmark}
            className="rounded-xl border border-accent/50 bg-accent/10 px-4 py-2 text-xs font-medium text-accent hover:bg-accent/20"
          >
            Connect Crossmark
          </button>
          <button
            type="button"
            onClick={connectGemWallet}
            className="rounded-xl border border-border px-4 py-2 text-xs font-medium text-foreground hover:bg-surface-2"
          >
            Connect GemWallet
          </button>
          <button
            type="button"
            onClick={() => setShowXamanPanel((v) => !v)}
            className="rounded-xl border border-border px-4 py-2 text-xs font-medium text-foreground hover:bg-surface-2"
          >
            Xaman (Xumm) Mobile Sign
          </button>
        </div>

        <div className="grid gap-4 sm:grid-cols-3 pt-2">
          <label className="block text-xs space-y-1">
            <span className="text-muted">XRPL DEX / AMM pair</span>
            <select
              value={pairId}
              onChange={(e) => {
                setPairId(e.target.value);
                setQuote(null);
              }}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            >
              {XRPL_PAIRS.map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
            </select>
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted">Amount ({pair.side === "sell_xrp" ? "XRP" : pair.currencyLabel})</span>
            <input
              type="number"
              min="1"
              step="1"
              value={amountIn}
              onChange={(e) => setAmountIn(e.target.value)}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            />
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted">Slippage guardrail (%)</span>
            <select
              value={slippagePct}
              onChange={(e) => setSlippagePct(Number(e.target.value))}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            >
              <option value={0.5}>0.5%</option>
              <option value={1}>1.0%</option>
              <option value={3}>3.0%</option>
            </select>
          </label>
        </div>

        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            disabled={quoteLoading}
            onClick={fetchLiveXrplQuote}
            className="rounded-xl border border-accent/50 px-4 py-2 text-sm text-accent hover:bg-accent/10 disabled:opacity-50"
          >
            {quoteLoading ? "Fetching XRPL book_offers / amm_info…" : "Preview Live XRPL Quote"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={signWithConnectedXrplWallet}
            className="rounded-xl bg-accent px-5 py-2 text-sm font-medium text-accent-foreground hover:bg-accent/90 disabled:opacity-50"
          >
            {busy ? "Awaiting wallet signature…" : "Mirror Now (Sign XRPL OfferCreate)"}
          </button>
        </div>

        {statusMsg && <p className="text-xs text-emerald-400">{statusMsg}</p>}
        {errorMsg && <p className="text-xs text-red-400">{errorMsg}</p>}

        {quote && (
          <div className="rounded-xl border border-border/70 bg-surface-2 p-4 text-xs space-y-1.5">
            <div className="flex justify-between">
              <span className="text-muted">Quote source</span>
              <span className="font-mono">{quote.source} ({quote.offerCount} top offers)</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted">Estimated receive</span>
              <span className="font-mono font-semibold text-accent">
                {quote.estimatedOut.toFixed(4)} {pair.side === "sell_xrp" ? pair.currencyLabel : "XRP"}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted">Min receive ({slippagePct}% slippage guardrail)</span>
              <span className="font-mono">
                {quote.minOut.toFixed(4)} {pair.side === "sell_xrp" ? pair.currencyLabel : "XRP"}
              </span>
            </div>
            {quote.ammPoolNote && <p className="text-muted">{quote.ammPoolNote}</p>}
            {quote.fundedDepthIn !== undefined && (
              <p className="text-muted">
                Funded book depth (top offers): {quote.fundedDepthIn.toFixed(4)} {pair.side === "sell_xrp" ? pair.currencyLabel : "XRP"}
                {quote.unfundedOffers ? " · ignored " + quote.unfundedOffers + " unfunded offer(s)" : ""}
              </p>
            )}
          </div>
        )}

        <details className="rounded-xl border border-border/60 bg-surface-2 p-3 text-xs" open={showXamanPanel}>
          <summary className="cursor-pointer font-medium text-foreground">
            Unsigned XRPL OfferCreate payload preview &amp; Xaman (Xumm) signing
          </summary>
          <pre className="mt-2 overflow-x-auto rounded-lg bg-black/40 p-3 font-mono text-[11px] text-emerald-300">
            {JSON.stringify(unsignedOfferTx, null, 2)}
          </pre>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => {
                navigator.clipboard?.writeText(JSON.stringify(unsignedOfferTx, null, 2));
                setStatusMsg("Copied unsigned XRPL OfferCreate JSON to clipboard.");
              }}
              className="rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-surface"
            >
              Copy Unsigned Payload JSON
            </button>
            <a
              href={xamanDeepLink}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-lg border border-accent/40 px-3 py-1.5 text-xs text-accent hover:bg-accent/10"
            >
              Open Xaman (Xumm) ↗
            </a>
          </div>
        </details>
      </div>

      <div className="rounded-2xl border border-border bg-surface p-6 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Queued XRPL Mirror Signals</h3>
          <Link href="/dashboard" className="text-xs text-accent hover:underline">
            Dashboard →
          </Link>
        </div>
        {signals.length === 0 ? (
          <p className="text-xs text-muted">
            No queued XRPL signals for {formatAddress(alphaAddress)} right now. Use the live XRPL OfferCreate panel above to execute a client-signed mirror anytime.
          </p>
        ) : (
          <ul className="divide-y divide-border/50 text-xs">
            {signals.map((sig, i) => (
              <li key={sig.txHash || sig.id || i} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                <div>
                  <p className="font-medium">
                    {sig.txType || "OfferCreate"} · <span className="font-mono text-muted">{formatAddress(sig.alphaWallet)}</span>
                  </p>
                  <p className="text-muted">
                    {sig.detail || (sig.ledgerSeq ? `Ledger #${sig.ledgerSeq}` : "XRPL DEX signal")}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={signWithConnectedXrplWallet}
                  className="rounded-lg border border-accent/40 px-3 py-1.5 text-xs font-medium text-accent hover:bg-accent/10"
                >
                  Mirror Now (Sign)
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

"use client";

import { useCallback, useEffect, useState } from "react";
import { isQuotableDecimalAmount, sanitizeDecimalAmountInput } from "@/lib/tron";

interface TronQuoteResponse {
  chain: "tron";
  dex: string;
  routerAddress: string;
  tokenIn: { symbol: string; address: string; decimals: number; amount: string; amountBase: string };
  tokenOut: { symbol: string; address: string; decimals: number; amount: string; amountBase: string };
  minAmountOut: string;
  minAmountOutBase: string;
  slippageBps: number;
  effectivePrice: number;
  route: string[];
  feeLimitSun: number;
  unsignedTxTemplate: {
    contractAddress: string;
    functionSelector: string;
    callValueSun: string;
    feeLimitSun: number;
    deadline: number;
    path: string[];
    amountInBase: string;
    amountOutMinBase: string;
    requiresApproval: boolean;
    approvalToken: string | null;
  };
  provider: string;
  highThroughput: boolean;
  nonCustodial: boolean;
  quotedAt: string;
  error?: string;
}

interface TronLinkWindow extends Window {
  tronLink?: {
    ready?: boolean;
    request?: (args: { method: string }) => Promise<{ code?: number; message?: string }>;
    tronWeb?: TronWebLike;
  };
  tronWeb?: TronWebLike;
}

interface TronWebLike {
  ready?: boolean;
  defaultAddress?: { base58?: string };
  transactionBuilder?: {
    triggerSmartContract: (
      contractAddress: string,
      functionSelector: string,
      options: { feeLimit: number; callValue: number },
      parameters: Array<{ type: string; value: unknown }>,
      issuerAddress: string,
    ) => Promise<{ result?: { result?: boolean }; transaction?: unknown }>;
  };
  trx?: {
    sign: (tx: unknown) => Promise<unknown>;
    sendRawTransaction: (signedTx: unknown) => Promise<{ result?: boolean; txid?: string; message?: string }>;
  };
}

const TOKENS = ["TRX", "USDT", "USDD", "JST", "SUN"] as const;
const SLIPPAGES = [
  { label: "0.5%", bps: 50 },
  { label: "1.0%", bps: 100 },
  { label: "3.0%", bps: 300 },
] as const;

export function TronDirectDexPanel({ alphaAddress }: { alphaAddress: string }) {
  const [tokenIn, setTokenIn] = useState<string>("TRX");
  const [tokenOut, setTokenOut] = useState<string>("USDT");
  const [amountIn, setAmountIn] = useState<string>("100");
  const [slippageBps, setSlippageBps] = useState<number>(100);
  const [quote, setQuote] = useState<TronQuoteResponse | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [showUnsigned, setShowUnsigned] = useState(false);

  const [tronAddress, setTronAddress] = useState<string | null>(null);
  const [hasTronLink, setHasTronLink] = useState<boolean>(false);
  const [txStatus, setTxStatus] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [signing, setSigning] = useState(false);

  useEffect(() => {
    const win = window as TronLinkWindow;
    const detected = Boolean(win.tronLink || win.tronWeb);
    setHasTronLink(detected);
    const addr = win.tronWeb?.defaultAddress?.base58 || win.tronLink?.tronWeb?.defaultAddress?.base58 || null;
    if (addr) setTronAddress(addr);
  }, []);

  const fetchQuote = useCallback(async () => {
    if (tokenIn === tokenOut) {
      setQuoteError("Select two different TRON tokens.");
      setQuote(null);
      return;
    }
    const amount = amountIn.trim();
    if (!isQuotableDecimalAmount(amount) || amount.endsWith(".")) {
      setQuote(null);
      setQuoteError(amount ? "Enter a positive decimal amount." : "Enter an amount to quote.");
      setQuoteLoading(false);
      return;
    }
    setQuoteLoading(true);
    setQuoteError(null);
    try {
      const qs = new URLSearchParams({
        tokenIn,
        tokenOut,
        amountIn: amount,
        slippageBps: String(slippageBps),
      });
      const res = await fetch(`/api/tron-dex-quote?${qs.toString()}`);
      const json = (await res.json()) as TronQuoteResponse;
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setQuote(json);
    } catch (err) {
      setQuote(null);
      setQuoteError(err instanceof Error ? err.message : "SunSwap quote failed");
    } finally {
      setQuoteLoading(false);
    }
  }, [tokenIn, tokenOut, amountIn, slippageBps]);

  useEffect(() => {
    const t = setTimeout(() => {
      void fetchQuote();
    }, 200);
    return () => clearTimeout(t);
  }, [fetchQuote]);

  async function connectTronLink() {
    const win = window as TronLinkWindow;
    if (!win.tronLink && !win.tronWeb) {
      setTxStatus("TronLink browser extension not detected. Install TronLink or use WalletConnect / TronScan below.");
      return;
    }
    try {
      if (win.tronLink?.request) {
        const res = await win.tronLink.request({ method: "tron_requestAccounts" });
        if (res?.code && res.code !== 200) {
          setTxStatus(res.message || "TronLink connection request was declined.");
          return;
        }
      }
      const tw = win.tronWeb || win.tronLink?.tronWeb;
      const addr = tw?.defaultAddress?.base58;
      if (addr) {
        setTronAddress(addr);
        setTxStatus(`Connected TronLink wallet ${addr.slice(0, 6)}…${addr.slice(-4)}`);
      } else {
        setTxStatus("Unlock TronLink and approve account access to sign swaps.");
      }
    } catch (err) {
      setTxStatus(err instanceof Error ? err.message : "Failed to connect TronLink");
    }
  }

  async function executeClientSignedSwap() {
    if (!quote) return;
    const win = window as TronLinkWindow;
    const tw = win.tronWeb || win.tronLink?.tronWeb;
    const issuer = tronAddress || tw?.defaultAddress?.base58;
    if (!tw?.transactionBuilder || !tw?.trx || !issuer) {
      setTxStatus("Connect TronLink first — swaps are signed strictly inside your own wallet.");
      return;
    }

    setSigning(true);
    setTxStatus("Building unsigned SunSwap V2 transaction for your TronLink signature…");
    setTxHash(null);

    try {
      const tpl = quote.unsignedTxTemplate;
      const params =
        tpl.functionSelector.startsWith("swapExactETHForTokens")
          ? [
              { type: "uint256", value: tpl.amountOutMinBase },
              { type: "address[]", value: tpl.path },
              { type: "address", value: issuer },
              { type: "uint256", value: tpl.deadline },
            ]
          : [
              { type: "uint256", value: tpl.amountInBase },
              { type: "uint256", value: tpl.amountOutMinBase },
              { type: "address[]", value: tpl.path },
              { type: "address", value: issuer },
              { type: "uint256", value: tpl.deadline },
            ];

      const built = await tw.transactionBuilder.triggerSmartContract(
        tpl.contractAddress,
        tpl.functionSelector,
        { feeLimit: tpl.feeLimitSun, callValue: Number(tpl.callValueSun) },
        params,
        issuer,
      );
      if (!built?.transaction) {
        throw new Error("TronLink failed to build unsigned SunSwap transaction.");
      }
      setTxStatus("Waiting for your approval in TronLink…");
      const signed = await tw.trx.sign(built.transaction);
      const broadcast = await tw.trx.sendRawTransaction(signed);
      if (broadcast?.txid) {
        setTxHash(broadcast.txid);
        setTxStatus("Broadcast confirmed to TRON network.");
      } else {
        throw new Error(broadcast?.message || "Broadcast failed — verify TRC-20 allowance and Energy/TRX balance.");
      }
    } catch (err) {
      setTxStatus(err instanceof Error ? err.message : "Swap cancelled or failed in wallet.");
    } finally {
      setSigning(false);
    }
  }

  return (
    <div className="space-y-6 rounded-2xl border border-border bg-surface p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-xs font-medium uppercase tracking-wider text-accent">
            Non-custodial TRON Direct DEX · SunSwap V2
          </p>
          <h2 className="mt-1 text-lg font-semibold">Client-Signed SunSwap Execution</h2>
          <p className="mt-1 text-sm text-muted">
            Mirroring alpha wallet <span className="font-mono">{alphaAddress}</span> directly on SunSwap V2.
            Transactions are unsigned until you approve them in TronLink.
          </p>
        </div>
        <button
          type="button"
          onClick={connectTronLink}
          className="rounded-xl border border-accent/50 bg-accent/15 px-4 py-2 text-sm font-medium text-accent hover:bg-accent/25"
        >
          {tronAddress ? `TronLink: ${tronAddress.slice(0, 6)}…${tronAddress.slice(-4)}` : "Connect TronLink"}
        </button>
      </div>

      {!hasTronLink && (
        <div className="rounded-xl border border-border/80 bg-background/60 p-4 text-xs text-muted">
          <p className="font-medium text-foreground">No TronLink extension detected in this browser</p>
          <p className="mt-1">
            Install the official <strong>TronLink</strong> browser extension for one-click TRON signing, or use{" "}
            <strong>WalletConnect</strong> in TronLink Mobile / Trust Wallet / OKX Wallet and verify the{" "}
            <span className="font-mono">triggerSmartContract</span> parameters below on{" "}
            <a
              href="https://tronscan.org/#/contract/TKzxdSv2FZKQrEqkKVgp5DcwEXBEKMg2Ax/code"
              target="_blank"
              rel="noopener noreferrer"
              className="text-accent hover:underline"
            >
              TronScan ↗
            </a>
            .
          </p>
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-3">
        <div>
          <label className="block text-xs text-muted">Pay Token</label>
          <select
            value={tokenIn}
            onChange={(e) => setTokenIn(e.target.value)}
            className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
          >
            {TOKENS.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs text-muted">Receive Token</label>
          <select
            value={tokenOut}
            onChange={(e) => setTokenOut(e.target.value)}
            className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 text-sm"
          >
            {TOKENS.map((t) => (
              <option key={t} value={t}>{t}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs text-muted">Amount ({tokenIn})</label>
          <input
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            maxLength={32}
            value={amountIn}
            onChange={(e) => setAmountIn(sanitizeDecimalAmountInput(e.target.value))}
            className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 font-mono text-sm"
            placeholder="100"
            aria-invalid={amountIn.trim() !== "" && !isQuotableDecimalAmount(amountIn)}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted">Slippage guardrail:</span>
          {SLIPPAGES.map((s) => (
            <button
              key={s.bps}
              type="button"
              onClick={() => setSlippageBps(s.bps)}
              className={`rounded-lg px-2.5 py-1 text-xs font-medium ${
                slippageBps === s.bps
                  ? "bg-accent text-accent-foreground"
                  : "border border-border text-muted hover:text-foreground"
              }`}
            >
              {s.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void fetchQuote()}
          disabled={quoteLoading}
          className="rounded-lg border border-border px-3 py-1 text-xs text-muted hover:text-foreground"
        >
          {quoteLoading ? "Quoting…" : "Refresh quote"}
        </button>
      </div>

      {slippageBps >= 300 && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200">
          High slippage guardrail ({(slippageBps / 100).toFixed(1)}%) — verify SunSwap pool depth before signing.
        </div>
      )}

      {quoteError && (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-300">
          {quoteError}
        </div>
      )}

      {quote && (
        <div className="space-y-3 rounded-xl border border-border/80 bg-background/60 p-4 text-sm">
          <div className="flex items-baseline justify-between">
            <span className="text-muted">Live SunSwap V2 Quote</span>
            <span className="font-mono text-lg font-semibold text-accent">
              {quote.tokenOut.amount} {quote.tokenOut.symbol}
            </span>
          </div>
          <div className="grid gap-2 text-xs text-muted sm:grid-cols-2">
            <div>
              Effective price: <span className="font-mono text-foreground">1 {quote.tokenIn.symbol} ≈ {quote.effectivePrice} {quote.tokenOut.symbol}</span>
            </div>
            <div>
              Min received ({(quote.slippageBps / 100).toFixed(1)}%):{" "}
              <span className="font-mono text-foreground">{quote.minAmountOut} {quote.tokenOut.symbol}</span>
            </div>
            <div>
              Router: <span className="font-mono text-foreground">{quote.routerAddress.slice(0, 8)}…{quote.routerAddress.slice(-6)}</span>
            </div>
            <div>
              TVM feeLimit cap: <span className="font-mono text-foreground">{quote.feeLimitSun / 1e6} TRX</span> (Energy/Bandwidth)
            </div>
          </div>

          {quote.unsignedTxTemplate.requiresApproval && (
            <p className="text-xs text-amber-300">
              Note: TRC-20 input ({quote.tokenIn.symbol}) requires prior TRC-20 approval to the SunSwap V2 Router before swapping.
            </p>
          )}

          <div className="pt-2">
            <button
              type="button"
              onClick={() => setShowUnsigned((v) => !v)}
              className="text-xs text-accent hover:underline"
            >
              {showUnsigned ? "Hide unsigned triggerSmartContract payload" : "Inspect unsigned triggerSmartContract payload"}
            </button>
            {showUnsigned && (
              <pre className="mt-2 max-h-56 overflow-auto rounded-lg border border-border bg-black/40 p-3 font-mono text-[11px] text-muted">
                {JSON.stringify(quote.unsignedTxTemplate, null, 2)}
              </pre>
            )}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={executeClientSignedSwap}
          disabled={!quote || signing}
          className="rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-accent-foreground hover:bg-accent/90 disabled:opacity-50"
        >
          {signing ? "Awaiting TronLink signature…" : "Sign & Execute Swap in TronLink"}
        </button>
        <span className="text-xs text-muted">100% client-signed · AlphaMirror never holds keys</span>
      </div>

      {txStatus && (
        <div className="rounded-xl border border-border bg-background/70 px-4 py-3 text-xs text-muted">
          <p>{txStatus}</p>
          {txHash && (
            <a
              href={`https://tronscan.org/#/transaction/${encodeURIComponent(txHash)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-1 inline-block text-accent hover:underline"
            >
              View transaction on TronScan ↗
            </a>
          )}
        </div>
      )}
    </div>
  );
}

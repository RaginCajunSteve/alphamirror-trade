"use client";

import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import {
  buildTronLinkDeepLink, isQuotableDecimalAmount, sanitizeDecimalAmountInput,
  selectTronConnectMode, SUNSWAP_SELECTORS, type SunSwapTemplate,
} from "@/lib/tron";
import { detectMobile, detectInAppWalletBrowser } from "@/lib/wallet-picker";
import {
  connectTronWallet, hasInjectedTron, injectedSigner, prepareTronWalletConnect,
  walletConnectSigner, type TronSigner,
} from "@/lib/tron-wallet-client";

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
  unsignedTxTemplate: SunSwapTemplate;
  provider: string;
  highThroughput: boolean;
  nonCustodial: boolean;
  quotedAt: string;
  error?: string;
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

  const { isConnected } = useAccount();
  const [signer, setSigner] = useState<TronSigner | null>(null);
  const tronAddress = signer?.address;
  const [adapter, setAdapter] = useState<Awaited<ReturnType<typeof prepareTronWalletConnect>> | null>(null);
  const [injected, setInjected] = useState(false);
  const [deepLink, setDeepLink] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState("");
  const [txStatus, setTxStatus] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<string | null>(null);
  const [signing, setSigning] = useState(false);

  useEffect(() => {
    const mobile = detectMobile(navigator.userAgent, window.matchMedia("(pointer: coarse)").matches, window.innerWidth);
    const detected = hasInjectedTron();
    const inApp = detectInAppWalletBrowser(navigator.userAgent, mobile, detected);
    const { mode, showDeepLink } = selectTronConnectMode(detected, mobile, inApp);
    if (mode === "injected") {
      setInjected(true);
      setSigner(injectedSigner());
      return;
    }
    if (showDeepLink) setDeepLink(buildTronLinkDeepLink(window.location.href));
    let active = true;
    void prepareTronWalletConnect().then((client) => {
      if (active) setAdapter(client);
    }).catch(() => {
      if (active) setConnectionStatus("WalletConnect could not load. Reload the page or open it in TronLink.");
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!adapter) return;
    const sync = () => {
      setSigner(walletConnectSigner(adapter));
      setConnectionStatus("");
    };
    sync();
    adapter.on("disconnect", sync);
    adapter.on("accountsChanged", sync);
    return () => {
      adapter.off("disconnect", sync);
      adapter.off("accountsChanged", sync);
    };
  }, [adapter]);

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

  async function toggleWallet() {
    setConnecting(true);
    setConnectionStatus(signer ? "Disconnecting…" : "Waiting for your TRON wallet…");
    try {
      if (signer) {
        await signer.disconnect();
        setSigner(null);
      } else {
        setSigner(await connectTronWallet(adapter));
      }
      setConnectionStatus("");
    } catch (err) {
      setConnectionStatus(err instanceof Error ? err.message : "TRON connection failed.");
    } finally {
      setConnecting(false);
    }
  }

  async function executeClientSignedSwap() {
    if (!quote || !signer) return;
    setSigning(true);
    setTxHash(null);
    try {
      const tpl = quote.unsignedTxTemplate;
      if (tpl.requiresApproval) {
        if (!tpl.approvalToken) throw new Error("Missing approval token.");
        setTxStatus("Approve the exact input amount for SunSwap V2 in your wallet.");
        const approval = await signer.execute({
          ...tpl, functionSelector: SUNSWAP_SELECTORS.approve, contractAddress: tpl.approvalToken,
          callValueSun: "0",
        });
        setTxHash(approval);
      }
      setTxStatus("Review and sign the SunSwap V2 swap in your wallet.");
      setTxHash(await signer.execute(tpl));
      setTxStatus("Swap broadcast to TRON. Check confirmation on TronScan.");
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
            Mirroring alpha wallet <span className="break-all font-mono">{alphaAddress}</span> directly on SunSwap V2.
            Transactions are unsigned until you approve them in your TRON wallet.
          </p>
        </div>
        {isConnected && !tronAddress && (
          <p className="text-sm text-amber-300">
            Header wallet is EVM-only — connect a TRON wallet below via WalletConnect or TronLink to sign SunSwap swaps.
          </p>
        )}
        <div className="w-full space-y-2 text-sm">
          <button
            type="button"
            onClick={toggleWallet}
            disabled={connecting || signing || (!injected && !adapter)}
            className="rounded-xl border border-accent/50 bg-accent/15 px-4 py-2 font-medium text-accent hover:bg-accent/25 disabled:opacity-50"
          >
            {tronAddress ? "Disconnect TRON" : injected ? "Connect TronLink" : "Connect TRON Wallet"}
          </button>
          <p role="status" className="break-all text-muted">
            {connectionStatus || tronAddress || (!injected && !adapter ? "Loading TRON wallet options…" : "")}
          </p>
        </div>
        {!injected && !tronAddress && (
          <div className="rounded-xl border border-border/80 bg-background/60 p-4 text-xs text-muted">
            Use WalletConnect with a TRON wallet such as TronLink Mobile, Trust Wallet or OKX Wallet.
            {deepLink && (
              <a className="mt-2 block text-accent hover:underline" href={deepLink}>Open in TronLink App</a>
            )}
          </div>
        )}
      </div>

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
          disabled={!signer || !quote || signing || connecting || quoteLoading ||
            quote.tokenIn.symbol !== tokenIn || quote.tokenOut.symbol !== tokenOut ||
            quote.tokenIn.amount !== amountIn.trim() || quote.slippageBps !== slippageBps}
          className="rounded-xl bg-accent px-5 py-2.5 text-sm font-medium text-accent-foreground hover:bg-accent/90 disabled:opacity-50"
        >
          {signing ? "Awaiting wallet…" : "Sign & Execute Swap"}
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

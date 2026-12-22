"use client";

import { useState } from "react";
import Link from "next/link";
import { formatAddress } from "@/lib/scoring";
import {
  broadcastSolanaTransaction,
  requestSolanaSwap,
  type SolanaPriorityLevel,
  type SolanaSenderTier,
  type SolanaSwapProvider,
  type SolanaSwapResponse,
} from "@/lib/lowest-cost/jupiter-client";

const SOL_MINTS = [
  { symbol: "SOL", mint: "So11111111111111111111111111111111111111112", decimals: 9 },
  { symbol: "USDC", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
  { symbol: "USDT", mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6 },
  { symbol: "JUP", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", decimals: 6 },
  { symbol: "BONK", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", decimals: 5 },
] as const;

interface InjectedSolanaProvider {
  publicKey?: { toBase58(): string };
  connect: () => Promise<{ publicKey: { toBase58(): string } }>;
  disconnect?: () => Promise<void>;
  signTransaction?: (tx: unknown) => Promise<{ serialize(): Uint8Array }>;
  isPhantom?: boolean;
  isSolflare?: boolean;
}

function detectSolanaProvider(): { name: string; provider: InjectedSolanaProvider } | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    phantom?: { solana?: InjectedSolanaProvider };
    solflare?: InjectedSolanaProvider;
    solana?: InjectedSolanaProvider;
  };
  if (w.phantom?.solana) return { name: "Phantom", provider: w.phantom.solana };
  if (w.solflare) return { name: "Solflare", provider: w.solflare };
  if (w.solana) return { name: w.solana.isPhantom ? "Phantom" : "Solana Wallet", provider: w.solana };
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export function SolanaCopyPanel({ alphaAddress }: { alphaAddress: string }) {
  const [walletPubkey, setWalletPubkey] = useState<string | null>(null);
  const [walletName, setWalletName] = useState<string | null>(null);
  const [inputMint, setInputMint] = useState<string>(SOL_MINTS[0].mint);
  const [outputMint, setOutputMint] = useState<string>(SOL_MINTS[1].mint);
  const [amountUi, setAmountUi] = useState<string>("0.05");
  const [slippageBps, setSlippageBps] = useState<number>(100);
  const [provider, setProvider] = useState<SolanaSwapProvider>("auto");
  const [senderTier, setSenderTier] = useState<SolanaSenderTier>("swqos");
  const [priorityLevel, setPriorityLevel] = useState<SolanaPriorityLevel>("medium");
  const [mevProtect, setMevProtect] = useState<boolean>(true);
  const [quoteData, setQuoteData] = useState<SolanaSwapResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const inToken = SOL_MINTS.find((t) => t.mint === inputMint) ?? { symbol: "TOKEN", decimals: 9 };
  const outToken = SOL_MINTS.find((t) => t.mint === outputMint) ?? { symbol: "TOKEN", decimals: 6 };

  async function connectWallet() {
    setErrorMsg(null);
    const detected = detectSolanaProvider();
    if (!detected) {
      setErrorMsg("No Solana browser wallet detected. Install Phantom or Solflare to sign non-custodial Solana mirrors.");
      return;
    }
    try {
      const res = await detected.provider.connect();
      const pk = res?.publicKey?.toBase58?.() || detected.provider.publicKey?.toBase58?.();
      if (!pk) throw new Error("Wallet did not return a public key");
      setWalletPubkey(pk);
      setWalletName(detected.name);
      setStatusMsg(`Connected ${detected.name}: ${formatAddress(pk)}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to connect Solana wallet");
    }
  }

  function toAtomicAmount(): string {
    const parsed = Number(amountUi);
    if (!Number.isFinite(parsed) || parsed <= 0) throw new Error("Enter a positive swap amount");
    return String(Math.max(1, Math.floor(parsed * 10 ** inToken.decimals)));
  }

  async function fetchQuote(action: "quote" | "build") {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const atomic = toAtomicAmount();
      const res = await requestSolanaSwap({
        inputMint,
        outputMint,
        amount: atomic,
        slippageBps,
        userPublicKey: walletPubkey || alphaAddress,
        provider,
        priorityLevel,
        senderTier,
        action,
      });
      setQuoteData(res);
      setStatusMsg(
        action === "build"
          ? `Unsigned ${res.provider} transaction built with Helius Sender tip (${res.senderTip?.lamports ?? 0} lamports).`
          : `Live ${res.provider} quote ready.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Quote failed");
    } finally {
      setBusy(false);
    }
  }

  async function signAndSend() {
    setErrorMsg(null);
    setStatusMsg(null);
    const detected = detectSolanaProvider();
    if (!detected || !walletPubkey || !detected.provider.signTransaction) {
      setErrorMsg("Connect Phantom or Solflare first to sign client-side.");
      return;
    }
    setBusy(true);
    try {
      const atomic = toAtomicAmount();
      const built = await requestSolanaSwap({
        inputMint,
        outputMint,
        amount: atomic,
        slippageBps,
        userPublicKey: walletPubkey,
        provider,
        priorityLevel,
        senderTier,
        action: "build",
      });
      setQuoteData(built);
      if (!built.swapTransaction) throw new Error("No unsigned transaction returned");

      const safety = built.tokenSafety;
      if (safety && (safety.hasCriticalWarning || safety.priceImpactLevel === "high" || safety.priceImpactLevel === "warn")) {
        const msg = `Warning: ${safety.hasCriticalWarning ? "Critical Token Shield warning. " : ""}Price impact ${safety.priceImpactPct.toFixed(2)}%. Continue signing?`;
        if (!window.confirm(msg)) {
          setStatusMsg("Cancelled by user after safety guardrail.");
          return;
        }
      }

      const { VersionedTransaction } = await import("@solana/web3.js");
      const rawBytes = Uint8Array.from(atob(built.swapTransaction), (c) => c.charCodeAt(0));
      const tx = VersionedTransaction.deserialize(rawBytes);
      const signed = await detected.provider.signTransaction(tx);
      const signedB64 = bytesToBase64(signed.serialize());
      const sent = await broadcastSolanaTransaction(signedB64, {
        useSender: true,
        swqosOnly: senderTier === "swqos",
        mevProtect,
      });
      setStatusMsg(`Signed & broadcast via ${sent.route}: ${sent.signature}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Sign/broadcast failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-border bg-surface p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs uppercase tracking-wide text-accent">Non-custodial Solana copy &amp; mirror</p>
            <h2 className="mt-1 text-lg font-semibold">Client-side Solana execution (Helius Sender + Jupiter/DFlow)</h2>
          </div>
          <button
            type="button"
            onClick={connectWallet}
            className="rounded-xl bg-accent px-4 py-2 text-sm font-medium text-accent-foreground hover:bg-accent/90"
          >
            {walletPubkey ? `${walletName}: ${formatAddress(walletPubkey)}` : "Connect Phantom / Solflare"}
          </button>
        </div>

        <p className="text-xs text-muted">
          AlphaMirror never holds your Solana private keys. Transactions are built unsigned via{" "}
          <code className="font-mono">/solana-swap</code> with Helius Sender tip injection, Token Shield checks, and simulation-based compute-unit sizing, then signed strictly in your browser wallet and sent via{" "}
          <code className="font-mono">/solana-send</code>.
        </p>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <label className="block text-xs space-y-1">
            <span className="text-muted">Pay token</span>
            <select
              value={inputMint}
              onChange={(e) => setInputMint(e.target.value)}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            >
              {SOL_MINTS.map((t) => (
                <option key={t.mint} value={t.mint}>{t.symbol}</option>
              ))}
            </select>
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted">Receive token</span>
            <select
              value={outputMint}
              onChange={(e) => setOutputMint(e.target.value)}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            >
              {SOL_MINTS.map((t) => (
                <option key={t.mint} value={t.mint}>{t.symbol}</option>
              ))}
            </select>
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted">Amount ({inToken.symbol})</span>
            <input
              type="number"
              min="0.0001"
              step="0.01"
              value={amountUi}
              onChange={(e) => setAmountUi(e.target.value)}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            />
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted">Max slippage (bps)</span>
            <input
              type="number"
              min={10}
              max={2000}
              step={10}
              value={slippageBps}
              onChange={(e) => setSlippageBps(Number(e.target.value) || 100)}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            />
          </label>
        </div>

        <div className="grid gap-4 sm:grid-cols-3">
          <label className="block text-xs space-y-1">
            <span className="text-muted">Swap router</span>
            <select
              value={provider}
              onChange={(e) => setProvider(e.target.value as SolanaSwapProvider)}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            >
              <option value="auto">Auto (Jupiter primary)</option>
              <option value="jupiter">Jupiter</option>
              <option value="dflow">DFlow</option>
            </select>
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted">Helius Sender tier</span>
            <select
              value={senderTier}
              onChange={(e) => setSenderTier(e.target.value as SolanaSenderTier)}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            >
              <option value="swqos">SWQOS (5,000 lamports tip)</option>
              <option value="max">Sender Max (1,000,000 lamports tip)</option>
            </select>
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted">Priority fee</span>
            <select
              value={priorityLevel}
              onChange={(e) => setPriorityLevel(e.target.value as SolanaPriorityLevel)}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            >
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
              <option value="veryHigh">Very High</option>
            </select>
          </label>
        </div>

        <label className="inline-flex items-center gap-2 text-xs text-foreground">
          <input
            type="checkbox"
            checked={mevProtect}
            onChange={(e) => setMevProtect(e.target.checked)}
            className="h-4 w-4 rounded border-border"
          />
          <span>MEV Protect ON (sandwich protection via Helius Sender)</span>
        </label>

        <div className="flex flex-wrap gap-3 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={() => fetchQuote("quote")}
            className="rounded-xl border border-accent/50 px-4 py-2 text-sm text-accent hover:bg-accent/10 disabled:opacity-50"
          >
            {busy ? "Working…" : "Preview Live Quote"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => fetchQuote("build")}
            className="rounded-xl border border-border px-4 py-2 text-sm text-foreground hover:bg-surface-2 disabled:opacity-50"
          >
            Build Unsigned Tx
          </button>
          <button
            type="button"
            disabled={busy || !walletPubkey}
            onClick={signAndSend}
            className="rounded-xl bg-accent px-5 py-2 text-sm font-medium text-accent-foreground hover:bg-accent/90 disabled:opacity-40"
          >
            Mirror Now (Sign in Wallet)
          </button>
          <Link
            href="/dashboard"
            className="rounded-xl border border-border px-4 py-2 text-sm text-muted hover:text-foreground"
          >
            Watch on Dashboard →
          </Link>
        </div>

        {statusMsg && <p className="text-xs text-emerald-400">{statusMsg}</p>}
        {errorMsg && <p className="text-xs text-red-400">{errorMsg}</p>}

        {quoteData && (
          <div className="rounded-xl border border-border/70 bg-surface-2 p-4 text-xs space-y-2">
            <div className="flex flex-wrap justify-between gap-2">
              <span className="text-muted">Estimated output ({outToken.symbol})</span>
              <span className="font-mono font-semibold text-accent">
                {(Number(quoteData.quote.outAmount) / 10 ** outToken.decimals).toLocaleString(undefined, { maximumFractionDigits: 6 })} {outToken.symbol}
              </span>
            </div>
            <div className="flex flex-wrap justify-between gap-2">
              <span className="text-muted">Router · Price impact</span>
              <span>{quoteData.provider} · {Number(quoteData.quote.priceImpactPct || 0).toFixed(3)}%</span>
            </div>
            {quoteData.senderTip && (
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-muted">Helius Sender tip</span>
                <span className="font-mono">{quoteData.senderTip.lamports.toLocaleString()} lamports ({quoteData.senderTip.tier})</span>
              </div>
            )}
            {quoteData.computeUnits && (
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-muted">Compute units</span>
                <span className="font-mono">
                  limit {quoteData.computeUnits.limit?.toLocaleString() ?? "—"} ({quoteData.computeUnits.source}
                  {quoteData.computeUnits.simulated ? `, sim ${quoteData.computeUnits.simulated.toLocaleString()}` : ""})
                </span>
              </div>
            )}
            {quoteData.tokenSafety && (
              <div className="flex flex-wrap justify-between gap-2">
                <span className="text-muted">Jupiter Token Shield</span>
                <span className={quoteData.tokenSafety.hasCriticalWarning ? "text-red-400 font-semibold" : "text-emerald-400"}>
                  {quoteData.tokenSafety.hasCriticalWarning ? "Critical warning — review before signing" : "Passed"}
                </span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { encodeFunctionData, maxUint256 } from "viem";
import {
  DIRECT_DEX_CONFIG,
  ERC20_MIN_ABI,
  type DirectDexChain,
} from "@/lib/lowest-cost/evm-direct-dex";
import { formatAddress } from "@/lib/scoring";

interface QuoteResponse {
  ok: boolean;
  error?: string;
  chain: DirectDexChain;
  chainLabel: string;
  chainId: number;
  chainHex: `0x${string}`;
  routerName: string;
  routerAddress: `0x${string}`;
  pair: {
    id: string;
    label: string;
    tokenInSymbol: string;
    tokenOutSymbol: string;
    tokenInAddress: `0x${string}`;
    tokenOutAddress: `0x${string}`;
    isNativeIn: boolean;
    decimalsIn: number;
    decimalsOut: number;
  };
  amountIn: string;
  amountInWei: string;
  amountOutFormatted: number;
  minAmountOutFormatted: number;
  effectiveRate: number;
  slippageBps: number;
  deadline: number;
  methodName: string;
  unsignedTx: {
    to: `0x${string}`;
    data: `0x${string}`;
    value: `0x${string}`;
    chainId: number;
    chainHex: `0x${string}`;
  };
  quotedAt: string;
}

interface Eip1193Provider {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
}

const SLIPPAGE_PRESETS = [
  { bps: 50, label: "0.5%" },
  { bps: 100, label: "1.0%" },
  { bps: 200, label: "2.0%" },
  { bps: 300, label: "3.0%" },
];

export function EvmDirectDexPanel({
  alphaAddress,
  chain,
}: {
  alphaAddress: string;
  chain: DirectDexChain;
}) {
  const cfg = DIRECT_DEX_CONFIG[chain];
  const fieldId = useId();
  const [pairId, setPairId] = useState(cfg.pairs[0].id);
  const activePair = cfg.pairs.find((p) => p.id === pairId) ?? cfg.pairs[0];
  const [amount, setAmount] = useState(cfg.pairs[0].defaultAmount);
  const [slippageBps, setSlippageBps] = useState(100);
  const [walletAddr, setWalletAddr] = useState<string | null>(null);
  const [walletChainHex, setWalletChainHex] = useState<string | null>(null);
  const [quote, setQuote] = useState<QuoteResponse | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(true);
  const [signingState, setSigningState] = useState<"idle" | "switching" | "approving" | "signing" | "submitted" | "error">("idle");
  const [txHash, setTxHash] = useState<string | null>(null);
  const [signError, setSignError] = useState<string | null>(null);

  const getProvider = (): Eip1193Provider | null => {
    if (typeof window === "undefined") return null;
    const eth = (window as unknown as { ethereum?: Eip1193Provider }).ethereum;
    return eth && typeof eth.request === "function" ? eth : null;
  };

  const fetchQuote = useCallback(async () => {
    setQuoteLoading(true);
    setQuoteError(null);
    try {
      const params = new URLSearchParams({
        chain,
        pair: pairId,
        amount: amount.trim() || activePair.defaultAmount,
        slippageBps: String(slippageBps),
      });
      if (walletAddr) params.set("recipient", walletAddr);
      const res = await fetch(`/api/evm-dex-quote?${params.toString()}`, { cache: "no-store" });
      const data = (await res.json()) as QuoteResponse;
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "Quote failed");
      }
      setQuote(data);
    } catch (err) {
      setQuote(null);
      setQuoteError(err instanceof Error ? err.message : "Failed to load live DEX quote");
    } finally {
      setQuoteLoading(false);
    }
  }, [chain, pairId, amount, slippageBps, walletAddr, activePair.defaultAmount]);

  useEffect(() => {
    const t = setTimeout(() => {
      void fetchQuote();
    }, 200);
    return () => clearTimeout(t);
  }, [fetchQuote]);

  const handlePairChange = (newPairId: string) => {
    setPairId(newPairId);
    const nextPair = cfg.pairs.find((p) => p.id === newPairId);
    if (nextPair) setAmount(nextPair.defaultAmount);
    setTxHash(null);
    setSignError(null);
  };

  const connectWallet = async () => {
    setSignError(null);
    const provider = getProvider();
    if (!provider) {
      setSignError("No EVM wallet detected. Install MetaMask or connect via WalletConnect.");
      return;
    }
    try {
      const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
      const chainHex = (await provider.request({ method: "eth_chainId" })) as string;
      if (accounts?.[0]) {
        setWalletAddr(accounts[0]);
        setWalletChainHex(chainHex?.toLowerCase() ?? null);
      }
    } catch (err) {
      setSignError(err instanceof Error ? err.message : "Wallet connection cancelled");
    }
  };

  const ensureChain = async (provider: Eip1193Provider) => {
    const currentHex = ((await provider.request({ method: "eth_chainId" })) as string)?.toLowerCase();
    if (currentHex === cfg.chainHex.toLowerCase()) {
      setWalletChainHex(currentHex);
      return;
    }
    setSigningState("switching");
    try {
      await provider.request({
        method: "wallet_switchEthereumChain",
        params: [{ chainId: cfg.chainHex }],
      });
      setWalletChainHex(cfg.chainHex.toLowerCase());
    } catch (err: unknown) {
      const code = (err as { code?: number })?.code;
      if (code === 4902 && (chain === "avalanche" || chain === "optimism")) {
        await provider.request({
          method: "wallet_addEthereumChain",
          params: [
            chain === "optimism"
              ? {
                  chainId: cfg.chainHex,
                  chainName: "OP Mainnet",
                  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
                  rpcUrls: [cfg.rpcUrlPublic],
                  blockExplorerUrls: ["https://optimistic.etherscan.io"],
                }
              : {
                  chainId: cfg.chainHex,
                  chainName: "Avalanche C-Chain",
                  nativeCurrency: { name: "Avalanche", symbol: "AVAX", decimals: 18 },
                  rpcUrls: [cfg.rpcUrlPublic],
                  blockExplorerUrls: ["https://snowtrace.io"],
                },
          ],
        });
        setWalletChainHex(cfg.chainHex.toLowerCase());
      } else {
        throw err;
      }
    }
  };

  const executeDirectSwap = async () => {
    setSignError(null);
    setTxHash(null);
    const provider = getProvider();
    if (!provider) {
      setSignError("No EVM wallet detected. Install MetaMask or Rabby to sign client-side.");
      return;
    }
    try {
      let signerAddr = walletAddr;
      if (!signerAddr) {
        const accounts = (await provider.request({ method: "eth_requestAccounts" })) as string[];
        signerAddr = accounts?.[0] ?? null;
        if (!signerAddr) throw new Error("Wallet connection required");
        setWalletAddr(signerAddr);
      }

      await ensureChain(provider);

      // Refresh unsigned tx with the exact connected recipient right before signing
      const params = new URLSearchParams({
        chain,
        pair: pairId,
        amount: amount.trim() || activePair.defaultAmount,
        slippageBps: String(slippageBps),
        recipient: signerAddr,
      });
      const res = await fetch(`/api/evm-dex-quote?${params.toString()}`, { cache: "no-store" });
      const freshQuote = (await res.json()) as QuoteResponse;
      if (!res.ok || !freshQuote.ok) {
        throw new Error(freshQuote.error || "Failed to build fresh unsigned transaction");
      }
      setQuote(freshQuote);

      // If selling an ERC-20 (e.g. USDC -> ETH/AVAX), check allowance and request approval first
      if (!freshQuote.pair.isNativeIn) {
        const allowanceData = encodeFunctionData({
          abi: ERC20_MIN_ABI,
          functionName: "allowance",
          args: [signerAddr as `0x${string}`, freshQuote.routerAddress],
        });
        const allowanceHex = (await provider.request({
          method: "eth_call",
          params: [{ to: freshQuote.pair.tokenInAddress, data: allowanceData }, "latest"],
        })) as string;
        const currentAllowance = allowanceHex && allowanceHex !== "0x" ? BigInt(allowanceHex) : BigInt(0);
        if (currentAllowance < BigInt(freshQuote.amountInWei)) {
          setSigningState("approving");
          const approveData = encodeFunctionData({
            abi: ERC20_MIN_ABI,
            functionName: "approve",
            args: [freshQuote.routerAddress, maxUint256],
          });
          await provider.request({
            method: "eth_sendTransaction",
            params: [{ from: signerAddr, to: freshQuote.pair.tokenInAddress, data: approveData }],
          });
        }
      }

      setSigningState("signing");
      const hash = (await provider.request({
        method: "eth_sendTransaction",
        params: [
          {
            from: signerAddr,
            to: freshQuote.unsignedTx.to,
            data: freshQuote.unsignedTx.data,
            value: freshQuote.unsignedTx.value,
          },
        ],
      })) as string;
      setTxHash(hash);
      setSigningState("submitted");
    } catch (err) {
      setSigningState("error");
      setSignError(err instanceof Error ? err.message : "Transaction cancelled or failed");
    }
  };

  const wrongNetwork =
    walletAddr !== null &&
    walletChainHex !== null &&
    walletChainHex.toLowerCase() !== cfg.chainHex.toLowerCase();

  return (
    <div className="space-y-4 rounded-2xl border border-accent/40 bg-surface p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="inline-flex items-center gap-2 rounded-full border border-accent/30 bg-accent/10 px-3 py-1 text-xs font-medium text-accent">
            Direct Client-Signed DEX Execution · {cfg.label}
          </div>
          <h2 className="mt-2 text-lg font-semibold">
            {cfg.routerName} (Non-Custodial)
          </h2>
          <p className="mt-1 text-xs text-muted">
            Mirror {formatAddress(alphaAddress)} directly on {cfg.label} with zero router custody —
            live on-chain quotes via <span className="font-mono">eth_call</span>, signed strictly in your own wallet.
          </p>
        </div>

        <button
          type="button"
          onClick={connectWallet}
          className="rounded-xl border border-border bg-surface-2 px-4 py-2 text-xs font-medium hover:border-accent"
        >
          {walletAddr ? `Connected: ${formatAddress(walletAddr)}` : "Connect EVM Wallet"}
        </button>
      </div>

      {wrongNetwork && (
        <div className="rounded-xl border border-yellow-500/40 bg-yellow-500/10 px-4 py-2.5 text-xs text-yellow-200">
          Your wallet is on chain <span className="font-mono">{walletChainHex}</span>. Signing will prompt
          a network switch to <strong>{cfg.label}</strong> (<span className="font-mono">{cfg.chainHex}</span>).
        </div>
      )}

      <div className="grid gap-4 sm:grid-cols-3">
        <div>
          <label htmlFor={`${fieldId}-pair`} className="block text-xs text-muted">Swap Pair</label>
          <select
            id={`${fieldId}-pair`}
            value={pairId}
            onChange={(e) => handlePairChange(e.target.value)}
            className="mt-1 w-full rounded-xl border border-border bg-surface-2 px-3 py-2 text-sm"
          >
            {cfg.pairs.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor={`${fieldId}-amount`} className="block text-xs text-muted">Amount ({activePair.tokenInSymbol})</label>
          <input
            id={`${fieldId}-amount`}
            type="number"
            min="0"
            step="any"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="mt-1 w-full rounded-xl border border-border bg-surface-2 px-3 py-2 font-mono text-sm"
          />
        </div>

        <div>
          <label className="block text-xs text-muted">Max Slippage Guardrail</label>
          <div className="mt-1 flex gap-1.5">
            {SLIPPAGE_PRESETS.map((preset) => (
              <button
                key={preset.bps}
                type="button"
                onClick={() => setSlippageBps(preset.bps)}
                className={`flex-1 rounded-lg border px-2 py-2 text-xs transition-colors ${
                  slippageBps === preset.bps
                    ? "border-accent bg-accent/15 text-accent"
                    : "border-border text-muted hover:text-foreground"
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {slippageBps > 200 && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2 text-xs text-amber-200">
          Slippage guardrail is above 2.0% ({(slippageBps / 100).toFixed(1)}%). Consider lowering it to limit sandwich/MEV risk.
        </div>
      )}

      <div className="rounded-xl border border-border bg-surface-2/60 p-4">
        <div className="flex items-center justify-between">
          <span className="text-xs font-medium text-muted">Live On-Chain DEX Quote</span>
          <button
            type="button"
            onClick={() => void fetchQuote()}
            disabled={quoteLoading}
            className="text-xs text-accent hover:underline disabled:opacity-50"
          >
            {quoteLoading ? "Quoting..." : "Refresh quote"}
          </button>
        </div>

        {quoteError && (
          <p className="mt-2 text-xs text-red-400">{quoteError}</p>
        )}

        {quote && (
          <div className="mt-3 grid gap-2 text-xs sm:grid-cols-2">
            <div>
              <span className="text-muted">Estimated output: </span>
              <span className="font-mono font-semibold text-foreground">
                {quote.amountOutFormatted} {quote.pair.tokenOutSymbol}
              </span>
            </div>
            <div>
              <span className="text-muted">Minimum received: </span>
              <span className="font-mono text-foreground">
                {quote.minAmountOutFormatted} {quote.pair.tokenOutSymbol}
              </span>
            </div>
            <div>
              <span className="text-muted">Rate: </span>
              <span className="font-mono text-foreground">
                1 {quote.pair.tokenInSymbol} ≈ {quote.effectiveRate} {quote.pair.tokenOutSymbol}
              </span>
            </div>
            <div>
              <span className="text-muted">Router: </span>
              <span className="font-mono text-foreground">{quote.routerName}</span>
            </div>
          </div>
        )}
      </div>

      {quote && (
        <div className="rounded-xl border border-border bg-surface-2/40 p-3 text-xs">
          <button
            type="button"
            onClick={() => setShowPreview((v) => !v)}
            className="flex w-full items-center justify-between font-medium text-muted hover:text-foreground"
          >
            <span>Unsigned Transaction Preview (Verify Before Signing)</span>
            <span>{showPreview ? "Hide" : "Show"}</span>
          </button>
          {showPreview && (
            <div className="mt-2 space-y-1 font-mono text-[11px] text-muted">
              <div>to: {quote.unsignedTx.to}</div>
              <div>method: {quote.methodName}</div>
              <div>chainId: {quote.unsignedTx.chainId} ({quote.unsignedTx.chainHex})</div>
              <div>value: {quote.unsignedTx.value}</div>
              <div>deadline: {quote.deadline}</div>
              <div className="truncate">data: {quote.unsignedTx.data.slice(0, 74)}...</div>
            </div>
          )}
        </div>
      )}

      {signError && (
        <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-2 text-xs text-red-300">
          {signError}
        </div>
      )}

      {txHash && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
          Swap submitted:{" "}
          <a
            href={`${cfg.explorerBase}${txHash}`}
            target="_blank"
            rel="noreferrer"
            className="font-mono underline"
          >
            {txHash}
          </a>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[11px] text-muted">
          100% non-custodial: AlphaMirror never holds private keys or submits transactions without your wallet signature.
        </p>
        <button
          type="button"
          onClick={() => void executeDirectSwap()}
          disabled={!quote || quoteLoading || signingState === "switching" || signingState === "approving" || signingState === "signing"}
          className="rounded-xl bg-accent px-5 py-2.5 text-sm font-semibold text-background transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {signingState === "switching"
            ? `Switching to ${cfg.label}...`
            : signingState === "approving"
              ? `Approving ${activePair.tokenInSymbol}...`
              : signingState === "signing"
                ? "Confirm in Wallet..."
                : `Sign & Swap on ${cfg.routerName.split(" ")[0]}`}
        </button>
      </div>
    </div>
  );
}

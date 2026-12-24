"use client";

import { WalletGate } from "@/components/WalletGate";
import { solanaWallet, useWalletAddress, walletFetch } from "@/lib/wallet-auth-client";
import React, { useEffect, useState, useCallback } from 'react';
import { useAccount } from 'wagmi';
import {
  fetchSolanaWalletOverview,
  type SolanaPriorityLevel,
  type SolanaSenderTier,
  type SolanaSwapProvider,
  type SolanaWalletOverview,
} from '@/lib/lowest-cost/jupiter-client';

import type { PendingMirror, SolanaMirror, SolanaWallet, WalletWindow } from '@/lib/lowest-cost/types';
import type { Eip1193Provider } from 'ethers';

const SOLANA_ADDR_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MINT_LABELS: Record<string, string> = {
  So11111111111111111111111111111111111111112: 'SOL',
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
};

function formatMint(mint?: string | null): string {
  if (!mint) return '—';
  return MINT_LABELS[mint] || `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

function formatUsd(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value >= 1000
    ? `${value.toLocaleString(undefined, { maximumFractionDigits: 0 })}`
    : `${value.toFixed(2)}`;
}

type PanelProps = { userId?: string; walletProvider?: Eip1193Provider | SolanaWallet };

export function UnifiedLiveMirrors({ userId, walletProvider }: PanelProps) {
  const connected = useWalletAddress();
  const address = userId ?? connected;
  if (!address) return <LivePanel />;
  return (
    <WalletGate address={address}>
      <LivePanel userId={address} walletProvider={walletProvider} />
    </WalletGate>
  );
}

function LivePanel({ userId, walletProvider }: PanelProps) {
  const { connector } = useAccount();
  const [pendings, setPendings] = useState<PendingMirror[]>([]);
  const [solanaMirrors, setSolanaMirrors] = useState<SolanaMirror[]>([]);
  const [loading, setLoading] = useState(false);

  // Add Solana wallet form state
  const [alphaInput, setAlphaInput] = useState('');
  const [perTradeInput, setPerTradeInput] = useState('100000000');
  const [dailyMaxInput, setDailyMaxInput] = useState('500000000');
  const [slippageInput, setSlippageInput] = useState('100');
  const [savingMirror, setSavingMirror] = useState(false);
  const [mirrorMsg, setMirrorMsg] = useState<string | null>(null);
  const [mirrorErr, setMirrorErr] = useState<string | null>(null);
  const [deletingSolanaId, setDeletingSolanaId] = useState<SolanaMirror['id'] | null>(null);
  const [solanaProvider, setSolanaProvider] = useState<SolanaSwapProvider>('auto');
  const [solanaPriority, setSolanaPriority] = useState<SolanaPriorityLevel>('medium');
  const [solanaSenderTier, setSolanaSenderTier] = useState<SolanaSenderTier>('swqos');
  const [solanaMevProtect, setSolanaMevProtect] = useState<boolean>(true);
  const [labelsLoading, setLabelsLoading] = useState(false);
  const [inspectedAddress, setInspectedAddress] = useState<string | null>(null);
  const [walletOverview, setWalletOverview] = useState<SolanaWalletOverview | null>(null);
  const [walletLoading, setWalletLoading] = useState(false);
  const [walletErr, setWalletErr] = useState<string | null>(null);

  const handleInspectSolanaWallet = async (address: string) => {
    if (inspectedAddress === address && walletOverview && !walletErr) {
      setInspectedAddress(null);
      setWalletOverview(null);
      return;
    }
    setInspectedAddress(address);
    setWalletLoading(true);
    setWalletErr(null);
    try {
      const data = await fetchSolanaWalletOverview(address);
      setWalletOverview(data);
    } catch (err) {
      setWalletOverview(null);
      setWalletErr(err instanceof Error ? err.message : 'Failed to read Solana wallet via Helius');
    } finally {
      setWalletLoading(false);
    }
  };

  const handleLoadWalletLabels = async () => {
    if (!inspectedAddress) return;
    setLabelsLoading(true);
    try {
      const data = await fetchSolanaWalletOverview(inspectedAddress, { includeLabels: true });
      setWalletOverview(data);
    } catch {
      // Keep existing overview if labels lookup fails
    } finally {
      setLabelsLoading(false);
    }
  };

  const fetchPendings = useCallback(async () => {
    if (!userId) return;
    try {
      const res = await walletFetch(`/pending-mirrors?userId=${encodeURIComponent(userId)}`);
      if (!res.ok) return;
      const data: { pending?: PendingMirror[] } = await res.json();
      setPendings(data.pending || []);
    } catch (e) {
      console.error('Failed to load live pending mirrors', e);
    }
  }, [userId]);

  const fetchSolanaMirrors = useCallback(async () => {
    if (!userId) return;
    try {
      const res = await walletFetch(`/solana-mirrors?userId=${encodeURIComponent(userId)}`);
      if (!res.ok) return;
      const data: { mirrors?: SolanaMirror[] } = await res.json();
      setSolanaMirrors(data.mirrors || []);
    } catch (e) {
      console.error('Failed to load tracked Solana wallets', e);
    }
  }, [userId]);

  useEffect(() => {
    if (userId) {
      const poll = () => {
        if (!document.hidden) void fetchPendings();
      };
      poll();
      void fetchSolanaMirrors();
      const id = setInterval(poll, 15000);
      document.addEventListener("visibilitychange", poll);
      return () => {
        clearInterval(id);
        document.removeEventListener("visibilitychange", poll);
      };
    }
  }, [userId, fetchPendings, fetchSolanaMirrors]);

  const handleAddSolanaMirror = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userId) return;
    setMirrorErr(null);
    setMirrorMsg(null);

    const trimmed = alphaInput.trim();
    if (!SOLANA_ADDR_RE.test(trimmed)) {
      setMirrorErr('Enter a valid base58 Solana wallet address (32–44 characters).');
      return;
    }
    const perTrade = Number(perTradeInput);
    const dailyMax = Number(dailyMaxInput);
    const slippageBps = Number(slippageInput);
    if (!Number.isFinite(perTrade) || perTrade <= 0 || !Number.isFinite(dailyMax) || dailyMax <= 0) {
      setMirrorErr('Per-trade cap and daily max must be positive numbers.');
      return;
    }
    if (!Number.isInteger(slippageBps) || slippageBps < 1 || slippageBps > 5000) {
      setMirrorErr('Slippage must be an integer between 1 and 5000 bps.');
      return;
    }

    setSavingMirror(true);
    try {
      const res = await walletFetch('/solana-mirrors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alphaWallet: trimmed,
          caps: { perTrade, dailyMax, slippageBps },
          active: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMirrorErr((data as { error?: string }).error || 'Failed to save Solana mirror.');
        return;
      }
      setAlphaInput('');
      const synced = (data as { webhookSync?: { synced?: boolean } }).webhookSync?.synced;
      setMirrorMsg(synced ? 'Solana wallet added and synced to Helius webhook.' : 'Solana wallet saved.');
      await fetchSolanaMirrors();
    } catch (err) {
      setMirrorErr(err instanceof Error ? err.message : 'Failed to save Solana mirror.');
    } finally {
      setSavingMirror(false);
    }
  };

  const handleToggleSolanaMirror = async (mirror: SolanaMirror) => {
    setMirrorErr(null);
    setMirrorMsg(null);
    try {
      const res = await walletFetch('/solana-mirrors', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: mirror.id, active: !mirror.active }),
      });
      if (!res.ok) {
        setMirrorErr('Failed to update Solana mirror status.');
        return;
      }
      await fetchSolanaMirrors();
    } catch {
      setMirrorErr('Failed to update Solana mirror status.');
    }
  };

  const handleDeleteSolanaMirror = async (mirror: SolanaMirror) => {
    setMirrorErr(null);
    setMirrorMsg(null);
    setDeletingSolanaId(mirror.id);
    try {
      const res = await walletFetch(`/solana-mirrors?id=${encodeURIComponent(String(mirror.id))}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let detail = '';
        try {
          const data = JSON.parse(text) as { error?: unknown };
          if (typeof data?.error === 'string') detail = data.error;
        } catch {
          const trimmed = text.trim();
          if (trimmed && trimmed.length < 200 && !trimmed.startsWith('<')) detail = trimmed;
        }
        if (res.status === 401) detail = detail ? `${detail} — sign in with your wallet again` : 'wallet session expired, sign in again';
        setMirrorErr(`Failed to remove Solana wallet (${res.status}${detail ? `: ${detail}` : ''}).`);
        if (res.status === 404) await fetchSolanaMirrors();
        return;
      }
      setSolanaMirrors((prev) => prev.filter((m) => m.id !== mirror.id));
      setMirrorMsg('Removed Solana wallet and updated Helius webhook.');
      await fetchSolanaMirrors();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setMirrorErr(`Failed to remove Solana wallet (network error${message ? `: ${message}` : ''}).`);
    } finally {
      setDeletingSolanaId(null);
    }
  };

  const handleExecute = async (p: PendingMirror) => {
    if (!userId) return;
    setLoading(true);
    try {
      const chain = (p.chain || '').toLowerCase();
      if (chain === 'bsc' || chain === 'bnb') {
        let prov = walletProvider;
        if (!prov && connector) {
          try {
            prov = await connector.getProvider() as Eip1193Provider;
          } catch {
            // Fall through to an injected provider when the connector is unavailable.
          }
        }
        if (!prov && (window as WalletWindow).ethereum) prov = (window as WalletWindow).ethereum;
        if (!prov) throw new Error('Connect an EVM wallet (MetaMask) for BSC mirror');
        const ethersMod = await import('ethers');
        const provider = new ethersMod.BrowserProvider(prov as Eip1193Provider);
        // Loaded on demand so ethers is not part of the dashboard's initial JS.
        const { executeBscClientMirror } = await import('@/lib/lowest-cost/bsc-client-mirror');
        const tx = await executeBscClientMirror(p, provider, prov as Eip1193Provider);
        alert(`BSC mirror sent: ${tx}`);
      } else {
        const solWallet = (walletProvider as SolanaWallet | undefined)?.signTransaction
          ? (walletProvider as SolanaWallet)
          : (solanaWallet() as SolanaWallet | undefined);
        if (!solWallet?.signTransaction) {
          alert('Connect Phantom (or Solana wallet) to mirror on Solana');
          setLoading(false);
          return;
        }
        const { Connection } = await import('@solana/web3.js');
        const conn = new Connection(window.location.origin + '/solana-rpc', 'confirmed');
        // Loaded on demand so @solana/web3.js is not part of the dashboard's initial JS.
        const { executeSolanaMirror } = await import('@/lib/lowest-cost/solana-client');
        const res = await executeSolanaMirror(p, solWallet, {}, conn, {
          provider: solanaProvider,
          priorityLevel: solanaPriority,
          useSender: true,
          senderTier: solanaSenderTier,
          mevProtect: solanaMevProtect,
          confirmWarning: (msg) => window.confirm(msg),
        });
        alert(`Solana mirror sent via ${res.provider.toUpperCase()} (${res.route}): ${res.signature}`);
      }
      await fetchPendings();
    } catch (err) {
      console.error(err);
      const message = (err as { message?: unknown } | null | undefined)?.message;
      alert(`Mirror failed: ${message || err}`);
    } finally {
      setLoading(false);
    }
  };

  const hasPendings = pendings.length > 0;

  return (
    <div className="rounded-xl border border-accent/40 bg-surface p-5 my-4 space-y-4">
      <div>
        <h3 className="font-semibold text-lg">🚀 Client-signed Mirrors — Solana + BSC (you sign every transaction)</h3>
        <p className="text-sm text-muted mt-1">
          Follow elite wallets on Solana (via Helius webhooks + Jupiter) or BSC (PancakeSwap).
          When they trade, a pending mirror appears here. <strong>You sign the transaction yourself</strong> — zero server gas cost, you keep full custody.
        </p>
      </div>

      {userId && (
        <div className="rounded-lg border border-border/60 bg-surface-2 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-semibold">Tracked Solana Wallets (Helius Webhook + Wallet API)</h4>
            <div className="flex items-center gap-2 text-xs">
              {SOLANA_ADDR_RE.test(userId) && (
                <button
                  type="button"
                  onClick={() => handleInspectSolanaWallet(userId)}
                  className="rounded border border-border px-2 py-0.5 text-xs hover:border-accent"
                >
                  {inspectedAddress === userId ? 'Hide My Wallet' : 'Inspect My Wallet'}
                </button>
              )}
              <span className="text-muted">{solanaMirrors.filter((m) => m.active).length} active</span>
            </div>
          </div>

          <form onSubmit={handleAddSolanaMirror} className="grid gap-2 sm:grid-cols-12">
            <input
              type="text"
              value={alphaInput}
              onChange={(e) => setAlphaInput(e.target.value)}
              placeholder="Solana alpha wallet (base58)"
              className="sm:col-span-5 rounded border border-border bg-surface px-2.5 py-1.5 text-xs"
              required
            />
            <input
              type="number"
              min="1"
              step="1"
              value={perTradeInput}
              onChange={(e) => setPerTradeInput(e.target.value)}
              placeholder="Per-trade cap (base units)"
              title="Per-trade cap in token base units (e.g. 100000000 = 0.1 SOL)"
              className="sm:col-span-2 rounded border border-border bg-surface px-2 py-1.5 text-xs"
              required
            />
            <input
              type="number"
              min="1"
              step="1"
              value={dailyMaxInput}
              onChange={(e) => setDailyMaxInput(e.target.value)}
              placeholder="Daily max"
              title="Daily max cap in base units"
              className="sm:col-span-2 rounded border border-border bg-surface px-2 py-1.5 text-xs"
              required
            />
            <input
              type="number"
              min="1"
              max="5000"
              step="1"
              value={slippageInput}
              onChange={(e) => setSlippageInput(e.target.value)}
              placeholder="Slippage bps"
              title="Slippage tolerance in basis points (100 = 1%)"
              className="sm:col-span-1 rounded border border-border bg-surface px-2 py-1.5 text-xs"
              required
            />
            <button
              type="submit"
              disabled={savingMirror}
              className="sm:col-span-2 rounded bg-accent px-3 py-1.5 text-xs font-medium text-black disabled:opacity-60"
            >
              {savingMirror ? 'Saving…' : 'Track Wallet'}
            </button>
          </form>

          {mirrorErr && <p role="alert" className="text-xs text-red-400">{mirrorErr}</p>}
          {mirrorMsg && <p role="status" className="text-xs text-emerald-400">{mirrorMsg}</p>}

          {solanaMirrors.length > 0 ? (
            <div className="space-y-1.5">
              {solanaMirrors.map((m) => (
                <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 rounded bg-surface px-3 py-2 text-xs">
                  <div className="space-x-2">
                    <span className="font-mono">{m.alphaWallet.slice(0, 6)}…{m.alphaWallet.slice(-6)}</span>
                    <span className={m.active ? 'text-emerald-400' : 'text-muted'}>
                      {m.active ? 'Active' : 'Paused'}
                    </span>
                    <span className="text-muted">
                      cap {String(m.caps?.perTrade ?? 100)} · slip {m.caps?.slippageBps ?? 100}bps
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleInspectSolanaWallet(m.alphaWallet)}
                      className="rounded border border-border px-2 py-0.5 text-xs hover:border-accent"
                    >
                      {inspectedAddress === m.alphaWallet ? 'Hide' : 'Inspect'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleToggleSolanaMirror(m)}
                      className="rounded border border-border px-2 py-0.5 text-xs hover:border-accent"
                    >
                      {m.active ? 'Pause' : 'Resume'}
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteSolanaMirror(m)}
                      disabled={deletingSolanaId !== null}
                      className="rounded border border-red-500/40 px-2 py-0.5 text-xs text-red-400 hover:bg-red-500/10 disabled:opacity-50"
                    >
                      {deletingSolanaId === m.id ? 'Removing…' : 'Remove'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted">No Solana wallets tracked yet. Add any base58 Solana wallet above to start receiving Helius swap alerts.</p>
          )}

          {inspectedAddress && (
            <div className="rounded-lg border border-accent/30 bg-surface p-3 space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="font-mono text-foreground">
                  Helius Wallet Read: {inspectedAddress.slice(0, 6)}…{inspectedAddress.slice(-6)}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setInspectedAddress(null);
                    setWalletOverview(null);
                    setWalletErr(null);
                  }}
                  className="text-muted underline hover:text-foreground"
                >
                  Close
                </button>
              </div>
              {walletLoading && <p className="text-muted">Loading SOL balance, SPL tokens &amp; recent swaps via Helius…</p>}
              {walletErr && <p role="alert" className="text-red-400">{walletErr}</p>}
              {!walletLoading && walletOverview && (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap gap-4">
                    <div>
                      <span className="text-muted">SOL:</span>{' '}
                      <span className="font-medium">{walletOverview.solBalance.toFixed(4)}</span>
                      {walletOverview.solUsdValue !== null && (
                        <span className="text-muted"> ({formatUsd(walletOverview.solUsdValue)})</span>
                      )}
                    </div>
                    {walletOverview.totalUsdValue !== null && (
                      <div>
                        <span className="text-muted">Total USD:</span>{' '}
                        <span className="font-medium">{formatUsd(walletOverview.totalUsdValue)}</span>
                      </div>
                    )}
                    <span className="text-muted">via Helius {walletOverview.source === 'das' ? 'DAS' : 'Wallet API'}</span>
                  </div>

                  {walletOverview.tokens.length > 0 && (
                    <div>
                      <p className="text-muted mb-1">Top SPL Holdings:</p>
                      <div className="flex flex-wrap gap-1.5">
                        {walletOverview.tokens.slice(0, 6).map((t) => (
                          <span key={t.mint} className="rounded bg-surface-2 px-2 py-0.5 font-mono">
                            {t.symbol} {t.balance < 0.01 ? t.balance.toExponential(2) : t.balance.toLocaleString(undefined, { maximumFractionDigits: 3 })}
                            {t.usdValue !== null ? ` (${formatUsd(t.usdValue)})` : ''}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                      <p className="text-muted">Recent Parsed Swaps (Helius Parsed Events v1):</p>
                      {!walletOverview.identity && !walletOverview.fundedBy && (
                        <button
                          type="button"
                          onClick={handleLoadWalletLabels}
                          disabled={labelsLoading}
                          className="rounded border border-border px-2 py-0.5 text-[11px] hover:border-accent disabled:opacity-60"
                        >
                          {labelsLoading ? 'Loading…' : 'Check Entity & Funding'}
                        </button>
                      )}
                    </div>
                    {(walletOverview.identity || walletOverview.fundedBy) && (
                      <div className="mb-2 flex flex-wrap gap-2 rounded bg-surface-2 px-2 py-1 text-[11px]">
                        {walletOverview.identity && (
                          <span>
                            Entity:{' '}
                            <strong className="text-foreground">
                              {walletOverview.identity.name || walletOverview.identity.type}
                            </strong>
                            {walletOverview.identity.category ? ` (${walletOverview.identity.category})` : ''}
                          </span>
                        )}
                        {walletOverview.fundedBy && (
                          <span className="text-muted">
                            Funded by:{' '}
                            <span className="font-mono text-foreground">
                              {walletOverview.fundedBy.funderName || `${walletOverview.fundedBy.funder.slice(0, 6)}…${walletOverview.fundedBy.funder.slice(-4)}`}
                            </span>
                            {walletOverview.fundedBy.amount != null ? ` (${walletOverview.fundedBy.amount.toFixed(3)} ${walletOverview.fundedBy.symbol})` : ''}
                          </span>
                        )}
                      </div>
                    )}
                    {walletOverview.recentSwaps.length > 0 ? (
                      <div className="space-y-1">
                        {walletOverview.recentSwaps.slice(0, 5).map((s) => (
                          <div key={s.signature} className="flex flex-wrap items-center justify-between gap-2 rounded bg-surface-2 px-2 py-1">
                            <span>
                              <span className="font-medium">{s.source}</span>{' '}
                              {s.tokenIn && s.tokenOut ? (
                                <span>{formatMint(s.tokenIn)} → {formatMint(s.tokenOut)}</span>
                              ) : (
                                <span className="text-muted">{s.description || 'Swap'}</span>
                              )}
                            </span>
                            <a
                              href={`https://solscan.io/tx/${s.signature}`}
                              target="_blank"
                              rel="noreferrer"
                              className="font-mono text-accent underline"
                            >
                              {s.signature.slice(0, 8)}…
                            </a>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-muted">
                        {walletOverview.swapsUnavailable ? 'Recent swaps temporarily unavailable.' : 'No recent swaps found.'}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {userId && hasPendings && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="font-medium text-accent">Pending mirrors ready for you</span>
            <div className="flex items-center gap-2 text-xs">
              <label className="text-muted">
                Route:{' '}
                <select
                  value={solanaProvider}
                  onChange={(e) => setSolanaProvider(e.target.value as SolanaSwapProvider)}
                  className="rounded border border-border bg-surface px-1.5 py-0.5 text-xs text-foreground"
                >
                  <option value="auto">Auto (Jupiter)</option>
                  <option value="jupiter">Jupiter</option>
                  <option value="dflow">DFlow</option>
                </select>
              </label>
              <label className="text-muted">
                Fee:{' '}
                <select
                  value={solanaPriority}
                  onChange={(e) => setSolanaPriority(e.target.value as SolanaPriorityLevel)}
                  className="rounded border border-border bg-surface px-1.5 py-0.5 text-xs text-foreground"
                >
                  <option value="medium">Helius Medium</option>
                  <option value="high">Helius High</option>
                </select>
              </label>
              <label className="text-muted">
                Sender:{' '}
                <select
                  value={solanaSenderTier}
                  onChange={(e) => setSolanaSenderTier(e.target.value as SolanaSenderTier)}
                  className="rounded border border-border bg-surface px-1.5 py-0.5 text-xs text-foreground"
                >
                  <option value="swqos">SWQOS (0.000005 SOL)</option>
                  <option value="max">Sender Max (0.001 SOL)</option>
                </select>
              </label>
              <label className="inline-flex items-center gap-1 text-muted">
                <input
                  type="checkbox"
                  checked={solanaMevProtect}
                  onChange={(e) => setSolanaMevProtect(e.target.checked)}
                  className="accent-accent"
                />
                MEV protect
              </label>
              <button onClick={fetchPendings} className="underline">Refresh</button>
            </div>
          </div>
          {pendings.map((p, idx) => {
            const alpha = p.alpha_wallet || p.alphaWallet || '';
            const amt = p.amount_in || p.scaled_amount || '';
            const ch = (p.chain || 'unknown').toUpperCase();
            const tokenIn = p.token_in || p.tokenIn;
            const tokenOut = p.token_out || p.tokenOut;
            return (
              <div key={p.id ?? idx} className="flex items-center justify-between rounded bg-surface-2 px-3 py-2 text-sm">
                <div>
                  <span className="font-medium">{ch}</span>{' '}
                  <span className="text-muted">from</span> {alpha.slice(0, 10)}…
                  {tokenIn && tokenOut && (
                    <span className="ml-2 inline-flex items-center gap-1 text-xs text-muted">
                      {p.token_in_meta?.logo && (
                        <img src={p.token_in_meta.logo} alt="" className="h-3.5 w-3.5 rounded-full inline-block" />
                      )}
                      {p.token_in_meta?.symbol || formatMint(tokenIn)} →{' '}
                      {p.token_out_meta?.logo && (
                        <img src={p.token_out_meta.logo} alt="" className="h-3.5 w-3.5 rounded-full inline-block" />
                      )}
                      {p.token_out_meta?.symbol || formatMint(tokenOut)}
                    </span>
                  )}
                  <span className="ml-2 text-muted">amt {amt}</span>
                </div>
                <button
                  onClick={() => handleExecute(p)}
                  disabled={loading}
                  className="rounded bg-accent px-3 py-1 text-xs font-medium text-black disabled:opacity-60"
                >
                  {loading ? 'Signing…' : 'Mirror Now (Sign)'}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {userId && !hasPendings && (
        <div className="rounded-lg border border-border/60 bg-surface-2 p-3 text-sm">
          <p className="text-muted">No pending instant mirrors right now for your wallet.</p>
          <p className="mt-1 text-xs text-muted">
            Pendings appear automatically when tracked elite wallets make qualifying trades (Solana via Helius enhanced webhooks, BSC via free RPC polling).
          </p>
        </div>
      )}

      {!userId && (
        <p className="text-sm text-muted">Connect your wallet (MetaMask for BSC, Phantom for Solana) to add tracked Solana wallets and execute instant mirrors for your address.</p>
      )}

      <div className="pt-2 border-t border-border/60 text-xs space-y-1 text-muted">
        <p className="font-medium text-foreground">How to mirror Solana wallets:</p>
        <ol className="list-decimal list-inside space-y-0.5 pl-1">
          <li>Connect <strong>Phantom</strong> (or another Solana wallet) on the site.</li>
          <li>Add any Solana alpha wallet above — it automatically syncs to our Helius SWAP webhook.</li>
          <li>When that wallet swaps, a pending mirror appears here with the Jupiter quote ready.</li>
          <li>Click <strong>Mirror Now (Sign)</strong> and sign in Phantom. You keep full custody and pay only Solana network fees.</li>
        </ol>
        <p className="font-medium text-foreground mt-2">How to mirror BSC wallets:</p>
        <ol className="list-decimal list-inside space-y-0.5 pl-1">
          <li>Connect MetaMask and make sure you are on BSC network.</li>
          <li>When a tracked BSC alpha trades on PancakeSwap, a pending appears.</li>
          <li>Approve token (if needed) and sign the swap transaction directly.</li>
        </ol>
      </div>
    </div>
  );
}

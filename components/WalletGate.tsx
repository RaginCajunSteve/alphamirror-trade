"use client";

import { LegalNotice } from "@/components/LegalNotice";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import {
  solanaDeepLinks,
  rememberSolanaAddress,
  solanaPublicKeyOf,
  solanaWallet,
  useWalletAddress,
  useWalletAuth,
} from "@/lib/wallet-auth-client";

const AuthenticatedWallet = createContext<string | null>(null);

type Props = { address: string; children: ReactNode };

export function WalletGate({ address, children }: Props) {
  // Nested panels share their parent's session. Remount private state on account change.
  const current = useContext(AuthenticatedWallet);
  if (current === address) return children;
  return <WalletSession key={address} address={address}>{children}</WalletSession>;
}

function WalletSession({ address, children }: Props) {
  const { authenticated, busy, phase, error, signIn, cancel } = useWalletAuth(address);
  if (authenticated) {
    return <AuthenticatedWallet.Provider value={address}>{children}</AuthenticatedWallet.Provider>;
  }
  const label = phase === "checking"
    ? "Checking session…"
    : phase === "signing"
      ? "Waiting for signature…"
      : phase === "verifying"
        ? "Verifying…"
        : "Sign message to continue";
  const hint = phase === "signing"
    ? "Approve the signature request in your wallet. It only proves you own this wallet and does not move funds."
    : null;
  return (
    <div className="min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-surface p-6 text-center space-y-3">
      <p className="inline-flex items-center gap-1.5 rounded-full border border-accent/40 bg-accent/10 px-2.5 py-0.5 text-xs font-medium text-accent">
        <span className="h-2 w-2 rounded-full bg-accent" aria-hidden="true" />
        Wallet connected
      </p>
      <p className="break-all font-mono text-sm text-muted">{address}</p>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <button type="button" disabled={busy} onClick={signIn} aria-busy={busy}
          className="max-w-full rounded-lg bg-accent px-4 py-2 font-medium text-black disabled:opacity-60">
          {busy && phase !== "idle" ? label : "Sign message to continue"}
        </button>
        {busy && phase !== "checking" && (
          <button type="button" onClick={cancel}
            className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-foreground hover:border-accent/50">
            Cancel
          </button>
        )}
      </div>
      {hint && <p className="text-xs text-muted" role="status">{hint}</p>}
      <LegalNotice action="connecting your wallet or signing in" />
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
    </div>
  );
}

function errorText(err: unknown): string {
  if (err && typeof err === "object") {
    const e = err as { message?: unknown; code?: unknown };
    if (e.code === 4001) return "Connection request was rejected in the wallet.";
    if (typeof e.message === "string" && e.message.trim()) return e.message.trim();
  }
  if (typeof err === "string" && err.trim()) return err.trim();
  return "Unknown wallet error.";
}

export function ConnectSolana() {
  const connected = useWalletAddress();
  const solanaConnected = connected && !/^0x[\da-f]{40}$/i.test(connected) ? connected : undefined;
  const [error, setError] = useState("");
  const [connecting, setConnecting] = useState(false);
  // null until mounted, so server and first client render match.
  const [hasProvider, setHasProvider] = useState<boolean | null>(null);
  const [links, setLinks] = useState<{ phantom: string; solflare: string } | null>(null);

  useEffect(() => {
    setLinks(solanaDeepLinks(window.location.href, window.location.origin));
    const check = () => setHasProvider(Boolean(solanaWallet()?.connect));
    check();
    const id = window.setInterval(check, 1000);
    const stop = window.setTimeout(() => window.clearInterval(id), 15000);
    return () => {
      window.clearInterval(id);
      window.clearTimeout(stop);
    };
  }, []);

  async function connect() {
    setError("");
    const provider = solanaWallet();
    if (!provider?.connect) {
      setHasProvider(false);
      setError("No Solana wallet found in this browser. Open this page in Phantom or Solflare.");
      return;
    }
    setConnecting(true);
    try {
      const res = await provider.connect();
      const key = solanaPublicKeyOf(provider) ?? solanaPublicKeyOf(res);
      if (!key) {
        setError("The wallet connected but did not return an address. Unlock the wallet and try again.");
        return;
      }
      rememberSolanaAddress(key);
      window.dispatchEvent(new Event("solana-connected"));
    } catch (err) {
      setError(`Could not connect your Solana wallet: ${errorText(err)}`);
    } finally {
      setConnecting(false);
    }
  }

  if (solanaConnected) {
    return (
      <p className="mt-3 text-sm text-emerald-400">
        Connected Solana wallet: <span className="font-mono">{solanaConnected.slice(0, 6)}…{solanaConnected.slice(-6)}</span>
      </p>
    );
  }

  const showLinks = hasProvider === false && links;

  return (
    <div className="mt-3 space-y-2">
      {hasProvider !== false && (
        <button
          type="button"
          onClick={connect}
          disabled={connecting}
          className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-black disabled:opacity-60"
        >
          {connecting ? "Connecting…" : "Connect Solana wallet"}
        </button>
      )}
      {showLinks && (
        <div className="space-y-2">
          <p className="text-sm text-muted">
            No Solana wallet is available in this browser. On a phone, open this page inside your wallet app:
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <a
              href={links.phantom}
              className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-black"
            >
              Open in Phantom
            </a>
            <a
              href={links.solflare}
              className="rounded-lg border border-accent px-4 py-2 text-sm font-medium text-accent"
            >
              Open in Solflare
            </a>
          </div>
          <p className="text-xs text-muted">
            On desktop, install the Phantom or Solflare browser extension, then reload this page.
          </p>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
    </div>
  );
}

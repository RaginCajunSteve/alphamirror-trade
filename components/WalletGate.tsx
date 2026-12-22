"use client";

import { createContext, useContext, useState, type ReactNode } from "react";
import { solanaWallet, useWalletAuth } from "@/lib/wallet-auth-client";

const AuthenticatedWallet = createContext<string | null>(null);

type Props = { address: string; children: ReactNode };

export function WalletGate({ address, children }: Props) {
  // Nested panels share their parent's session. Remount private state on account change.
  const current = useContext(AuthenticatedWallet);
  if (current === address) return children;
  return <WalletSession key={address} address={address}>{children}</WalletSession>;
}

function WalletSession({ address, children }: Props) {
  const { authenticated, busy, error, signIn } = useWalletAuth(address);
  if (authenticated) {
    return <AuthenticatedWallet.Provider value={address}>{children}</AuthenticatedWallet.Provider>;
  }
  return (
    <div className="rounded-xl border border-border bg-surface p-6 text-center space-y-3">
      <p className="break-all font-mono text-sm text-muted">{address}</p>
      <button type="button" disabled={busy} onClick={signIn}
        className="rounded-lg bg-accent px-4 py-2 font-medium text-black disabled:opacity-60">
        {busy ? "Checking wallet…" : "Sign in with wallet"}
      </button>
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
    </div>
  );
}


export function ConnectSolana() {
  const [error, setError] = useState("");
  async function connect() {
    const provider = solanaWallet();
    if (!provider?.connect) {
      setError("Open this page with a Solana wallet such as Phantom.");
      return;
    }
    try {
      await provider.connect();
      window.dispatchEvent(new Event("solana-connected"));
    } catch {
      setError("Could not connect your Solana wallet. Try again.");
    }
  }
  return (
    <div className="mt-3">
      <button type="button" onClick={connect} className="text-accent underline">
        Connect Solana wallet
      </button>
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
    </div>
  );
}

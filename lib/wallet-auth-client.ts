"use client";

import { useEffect, useRef, useState } from "react";
import { useAccount, useSignMessage } from "wagmi";

interface SolanaProvider {
  publicKey?: { toString(): string } | null;
  connect(): Promise<unknown>;
  signMessage(message: Uint8Array): Promise<{ signature: Uint8Array } | Uint8Array>;
  on?(event: string, listener: () => void): void;
  off?(event: string, listener: () => void): void;
}

export function solanaWallet() {
  return (window as Window & { solana?: SolanaProvider }).solana;
}

export function useWalletAddress() {
  const { address, isConnected } = useAccount();
  const [solana, setSolana] = useState<string>();
  useEffect(() => {
    const wallet = solanaWallet();
    const refresh = () => setSolana(solanaWallet()?.publicKey?.toString());
    const disconnect = () => setSolana(undefined);
    refresh();
    window.addEventListener("solana-connected", refresh);
    wallet?.on?.("connect", refresh);
    wallet?.on?.("accountChanged", refresh);
    wallet?.on?.("disconnect", disconnect);
    return () => {
      window.removeEventListener("solana-connected", refresh);
      wallet?.off?.("connect", refresh);
      wallet?.off?.("accountChanged", refresh);
      wallet?.off?.("disconnect", disconnect);
    };
  }, []);
  return isConnected && address ? address : solana;
}

const expired = "wallet-session-expired";

// Only for same-origin endpoints scoped to the connected wallet.
export async function walletFetch(path: string, init?: RequestInit) {
  const response = await fetch(path, { ...init, credentials: "same-origin", cache: "no-store" });
  if (response.status === 401 || response.status === 403) {
    window.dispatchEvent(new Event(expired));
  }
  return response;
}

export function useWalletAuth(address: string) {
  const chain = /^0x[\da-f]{40}$/i.test(address) ? "evm" : "solana";
  const { signMessageAsync } = useSignMessage();
  const [authenticated, setAuthenticated] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const signing = useRef<AbortController | null>(null);

  useEffect(() => {
    let active = true;
    const invalidate = () => {
      signing.current?.abort();
      active = false;
      setAuthenticated(false);
      setBusy(false);
    };
    window.addEventListener(expired, invalidate);
    setAuthenticated(false);
    setBusy(true);
    fetch("/api/auth/session", { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const session = await response.json();
        if (!active) return;
        setAuthenticated(session.authenticated === true && session.chain === chain &&
          (chain === "evm" ? session.address.toLowerCase() === address.toLowerCase() : session.address === address));
      })
      .catch(() => { if (active) setError("Could not check wallet session."); })
      .finally(() => { if (active) setBusy(false); });
    return () => {
      signing.current?.abort();
      active = false;
      window.removeEventListener(expired, invalidate);
    };
  }, [address, chain]);

  async function signIn() {
    setBusy(true);
    setError("");
    const controller = new AbortController();
    signing.current = controller;
    const { signal } = controller;
    try {
      const query = new URLSearchParams({ address, chain });
      const nonce = await fetch(`/api/auth/nonce?${query}`, { cache: "no-store", signal });
      if (!nonce.ok) throw new Error();
      const { message, challengeToken } = await nonce.json();
      let signature: string;
      if (chain === "evm") {
        signature = await signMessageAsync({ message, account: address as `0x${string}` });
      } else {
        const wallet = solanaWallet();
        if (wallet?.publicKey?.toString() !== address) throw new Error();
        const signed = await wallet.signMessage(new TextEncoder().encode(message));
        const bytes = signed instanceof Uint8Array ? signed : signed.signature;
        signature = btoa(String.fromCharCode(...bytes));
      }
      const response = await fetch("/api/auth/verify", {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address, chain, message, signature, challengeToken }),
      });
      if (!response.ok || !(await response.json()).ok) throw new Error();
      setAuthenticated(true);
    } catch {
      setError("Sign-in failed. Check the connected wallet and try again.");
    } finally {
      setBusy(false);
    }
  }

  return { authenticated, busy, error, signIn };
}

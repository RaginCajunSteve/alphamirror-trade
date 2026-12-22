"use client";

import { useEffect, useRef, useState } from "react";
import { useAccount, useSignMessage } from "wagmi";

export interface SolanaProvider {
  publicKey?: { toString(): string; toBase58?(): string } | null;
  isConnected?: boolean;
  connect(options?: { onlyIfTrusted?: boolean }): Promise<unknown>;
  signMessage(message: Uint8Array): Promise<{ signature: Uint8Array } | Uint8Array>;
  signTransaction?<T>(transaction: T): Promise<T>;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  off?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

type SolanaWindow = Window & {
  solana?: SolanaProvider;
  phantom?: { solana?: SolanaProvider };
  solflare?: SolanaProvider;
  backpack?: SolanaProvider & { solana?: SolanaProvider };
};

// Address returned by connect() when a wallet reports it only on the response.
let connectedKey: string | undefined;

function isProvider(value: unknown): value is SolanaProvider {
  return !!value && typeof value === "object" && typeof (value as SolanaProvider).connect === "function";
}

/**
 * Returns the injected Solana wallet provider, preferring Phantom, then Solflare,
 * then Backpack, then any other wallet that set window.solana.
 */
export function solanaWallet(): SolanaProvider | undefined {
  if (typeof window === "undefined") return undefined;
  const w = window as SolanaWindow;
  const candidates: unknown[] = [
    w.phantom?.solana,
    w.solflare,
    w.backpack?.solana,
    w.backpack,
    w.solana,
  ];
  return candidates.find(isProvider);
}

function keyOf(value: unknown): string | undefined {
  const pk = (value as { publicKey?: { toString?(): string; toBase58?(): string } } | null | undefined)?.publicKey;
  if (!pk) return undefined;
  try {
    const s = typeof pk.toBase58 === "function" ? pk.toBase58() : pk.toString?.();
    return typeof s === "string" && s && s !== "[object Object]" ? s : undefined;
  } catch {
    return undefined;
  }
}

export function solanaDeepLinks(href: string, origin: string) {
  const page = encodeURIComponent(href);
  const ref = encodeURIComponent(origin);
  return {
    phantom: `https://phantom.app/ul/browse/${page}?ref=${ref}`,
    solflare: `https://solflare.com/ul/v1/browse/${page}?ref=${ref}`,
  };
}

export function useWalletAddress() {
  const { address, isConnected } = useAccount();
  const [solana, setSolana] = useState<string>();
  useEffect(() => {
    let bound: SolanaProvider | undefined;
    const refresh = () => {
      const wallet = solanaWallet();
      if (wallet !== bound) {
        unbind();
        bound = wallet;
        bind();
      }
      const key = keyOf(wallet);
      if (key) connectedKey = key;
      setSolana(key ?? connectedKey);
    };
    const disconnect = () => {
      connectedKey = undefined;
      setSolana(undefined);
    };
    const bind = () => {
      bound?.on?.("connect", refresh);
      bound?.on?.("accountChanged", refresh);
      bound?.on?.("disconnect", disconnect);
    };
    const unbind = () => {
      const off = bound?.off ?? bound?.removeListener;
      off?.call(bound, "connect", refresh);
      off?.call(bound, "accountChanged", refresh);
      off?.call(bound, "disconnect", disconnect);
    };
    refresh();
    window.addEventListener("solana-connected", refresh);
    // Wallet extensions/in-app browsers can inject after hydration.
    const poll = window.setInterval(refresh, 1000);
    const stopPoll = window.setTimeout(() => window.clearInterval(poll), 15000);
    return () => {
      window.clearInterval(poll);
      window.clearTimeout(stopPoll);
      window.removeEventListener("solana-connected", refresh);
      unbind();
    };
  }, []);

  // Eagerly reconnect (no prompt) when the wallet already trusts this site,
  // e.g. after Phantom's in-app browser reloads the page.
  useEffect(() => {
    if (solana) return;
    const wallet = solanaWallet();
    if (!wallet?.connect || keyOf(wallet)) return;
    wallet
      .connect({ onlyIfTrusted: true })
      .then(() => window.dispatchEvent(new Event("solana-connected")))
      .catch(() => {});
  }, [solana]);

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
        if (keyOf(wallet) !== address) throw new Error();
        const signed = await wallet!.signMessage(new TextEncoder().encode(message));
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

export function rememberSolanaAddress(key: string | undefined) {
  if (key) connectedKey = key;
}

export { keyOf as solanaPublicKeyOf };

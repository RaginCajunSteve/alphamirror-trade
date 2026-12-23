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

export type WalletAuthPhase = "idle" | "checking" | "signing" | "verifying";

const AUTH_FETCH_TIMEOUT_MS = 10_000;
const WALLET_SIGN_TIMEOUT_MS = 45_000;
const PROVIDER_PROBE_TIMEOUT_MS = 3_000;

class AuthTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthTimeoutError";
  }
}

class SignInError extends Error {}

/** Rejects if `promise` has not settled within `ms`, or as soon as `signal` aborts. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AuthTimeoutError(message)), ms);
    const onAbort = () => reject(new DOMException("Sign-in cancelled", "AbortError"));
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    });
  });
}

/** Same-origin auth fetch that always settles: aborts after AUTH_FETCH_TIMEOUT_MS. */
async function authFetch(path: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, AUTH_FETCH_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  if (signal.aborted) controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetch(path, { ...init, cache: "no-store", credentials: "same-origin", signal: controller.signal });
    // Read the body under the same timeout so a stalled body cannot hang sign-in either.
    const text = await response.text();
    return new Response(text, { status: response.status, headers: { "Content-Type": "application/json" } });
  } catch (error) {
    if (timedOut) throw new AuthTimeoutError("The sign-in server took too long to respond. Check your connection and try again.");
    if (signal.aborted) throw error;
    throw new SignInError("Could not reach the sign-in server. Check your connection and try again.");
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const value = await response.json();
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

type InjectedEthereum = {
  request(args: { method: string; params?: unknown[] }): Promise<unknown>;
  providers?: InjectedEthereum[];
};

/** Hex-encodes a UTF-8 message for personal_sign ("0x" + UTF-8 bytes), as EIP-1193 requires. */
export function utf8ToHex(message: string): string {
  return "0x" + Array.from(new TextEncoder().encode(message), (b) => b.toString(16).padStart(2, "0")).join("");
}

function injectedEthereum(): InjectedEthereum | undefined {
  if (typeof window === "undefined") return undefined;
  const eth = (window as Window & { ethereum?: InjectedEthereum }).ethereum;
  if (!eth || typeof eth.request !== "function") return undefined;
  // Several extensions can inject; prefer the MetaMask provider when it is listed.
  const list: InjectedEthereum[] = Array.isArray(eth.providers) ? eth.providers : [];
  return list.find((p) => (p as { isMetaMask?: boolean }).isMetaMask && typeof p.request === "function") ?? eth;
}

function errorCode(error: unknown): unknown {
  if (!error || typeof error !== "object") return undefined;
  const e = error as { code?: unknown; cause?: unknown; data?: { originalError?: { code?: unknown } } };
  return e.code ?? e.data?.originalError?.code ?? (e.cause && typeof e.cause === "object" ? (e.cause as { code?: unknown }).code : undefined);
}

function isUserRejection(error: unknown): boolean {
  if (errorCode(error) === 4001) return true;
  const name = error && typeof error === "object" ? (error as { name?: unknown }).name : undefined;
  const message = error instanceof Error ? error.message : "";
  return name === "UserRejectedRequestError" || /user rejected|user denied|rejected the request/i.test(message);
}

/**
 * Signs the EVM challenge. Prefers the injected EIP-1193 provider's personal_sign when it
 * reports the connected account (wagmi's connector can hang in mobile in-app browsers such as
 * MetaMask iOS), and falls back to wagmi's signMessageAsync otherwise. personal_sign over the
 * hex-encoded UTF-8 bytes produces the same EIP-191 signature that /api/auth/verify checks.
 */
async function signEvmMessage(
  message: string,
  address: string,
  signMessageAsync: (args: { message: string; account: `0x${string}` }) => Promise<string>,
  signal: AbortSignal,
): Promise<string> {
  const timeoutMessage =
    "Timed out waiting for the wallet signature. Open your wallet app, approve or dismiss the pending signature request, then try again.";
  const provider = injectedEthereum();
  if (provider) {
    let useInjected = false;
    try {
      const accounts = await withTimeout(
        provider.request({ method: "eth_accounts" }),
        PROVIDER_PROBE_TIMEOUT_MS,
        "probe timeout",
        signal,
      );
      useInjected = Array.isArray(accounts) &&
        accounts.some((a) => typeof a === "string" && a.toLowerCase() === address.toLowerCase());
    } catch (error) {
      if (signal.aborted) throw error;
      useInjected = false;
    }
    if (useInjected) {
      const signed = await withTimeout(
        provider.request({ method: "personal_sign", params: [utf8ToHex(message), address] }),
        WALLET_SIGN_TIMEOUT_MS,
        timeoutMessage,
        signal,
      );
      if (typeof signed !== "string" || !/^0x[\da-f]+$/i.test(signed)) {
        throw new SignInError("The wallet returned an unexpected signature. Try again.");
      }
      return signed;
    }
  }
  return withTimeout(
    signMessageAsync({ message, account: address as `0x${string}` }),
    WALLET_SIGN_TIMEOUT_MS,
    timeoutMessage,
    signal,
  );
}

function signInErrorMessage(error: unknown, chain: "evm" | "solana"): string {
  if (error instanceof AuthTimeoutError || error instanceof SignInError) return error.message;
  if (isUserRejection(error)) return "The signature request was rejected in the wallet. Tap sign in to try again.";
  if (errorCode(error) === -32002) {
    return "A wallet request is already pending. Open your wallet app and approve or dismiss it, then try again.";
  }
  const detail = error instanceof Error && error.message ? ` (${error.message.slice(0, 120)})` : "";
  return `Sign-in failed. Check the connected ${chain === "evm" ? "wallet" : "Solana wallet"} and try again.${detail}`;
}

export function useWalletAuth(address: string) {
  const chain: "evm" | "solana" = /^0x[\da-f]{40}$/i.test(address) ? "evm" : "solana";
  const { signMessageAsync } = useSignMessage();
  const [authenticated, setAuthenticated] = useState(false);
  const [busy, setBusy] = useState(true);
  const [phase, setPhase] = useState<WalletAuthPhase>("checking");
  const [error, setError] = useState("");
  const signing = useRef<AbortController | null>(null);
  const attempt = useRef(0);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const invalidate = () => {
      signing.current?.abort();
      active = false;
      setAuthenticated(false);
      setBusy(false);
      setPhase("idle");
    };
    window.addEventListener(expired, invalidate);
    setAuthenticated(false);
    setBusy(true);
    setPhase("checking");
    authFetch("/api/auth/session", {}, controller.signal)
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const session = await readJson(response);
        if (!active) return;
        setAuthenticated(session.authenticated === true && session.chain === chain &&
          typeof session.address === "string" &&
          (chain === "evm" ? session.address.toLowerCase() === address.toLowerCase() : session.address === address));
      })
      .catch(() => { if (active) setError("Could not check wallet session."); })
      .finally(() => {
        if (!active) return;
        setBusy(false);
        setPhase("idle");
      });
    return () => {
      controller.abort();
      signing.current?.abort();
      active = false;
      window.removeEventListener(expired, invalidate);
    };
  }, [address, chain]);

  function cancel() {
    if (!signing.current) return;
    attempt.current += 1;
    signing.current.abort();
    signing.current = null;
    setBusy(false);
    setPhase("idle");
    setError("Sign-in cancelled. Tap sign in to try again.");
  }

  async function signIn() {
    if (signing.current) return;
    const id = ++attempt.current;
    const current = () => attempt.current === id;
    setBusy(true);
    setPhase("signing");
    setError("");
    const controller = new AbortController();
    signing.current = controller;
    const { signal } = controller;
    try {
      const query = new URLSearchParams({ address, chain });
      const nonce = await authFetch(`/api/auth/nonce?${query}`, {}, signal);
      if (!nonce.ok) {
        const body = await readJson(nonce);
        throw new SignInError(typeof body.error === "string"
          ? `Could not start sign-in: ${body.error}. Try again shortly.`
          : "Could not start sign-in. Try again shortly.");
      }
      const { message, challengeToken } = await readJson(nonce);
      if (typeof message !== "string" || typeof challengeToken !== "string") {
        throw new SignInError("Could not start sign-in. Try again shortly.");
      }
      let signature: string;
      if (chain === "evm") {
        signature = await signEvmMessage(message, address, signMessageAsync, signal);
      } else {
        const wallet = solanaWallet();
        if (!wallet || keyOf(wallet) !== address) {
          throw new SignInError("The connected Solana wallet changed. Reconnect it and try again.");
        }
        const signed = await withTimeout(
          wallet.signMessage(new TextEncoder().encode(message)),
          WALLET_SIGN_TIMEOUT_MS,
          "Timed out waiting for the wallet signature. Open your wallet app, approve or dismiss the pending signature request, then try again.",
          signal,
        );
        const bytes = signed instanceof Uint8Array ? signed : signed.signature;
        signature = btoa(String.fromCharCode(...bytes));
      }
      if (!current()) return;
      setPhase("verifying");
      const response = await authFetch("/api/auth/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address, chain, message, signature, challengeToken }),
      }, signal);
      const body = await readJson(response);
      if (!response.ok || body.ok !== true) {
        throw new SignInError(response.status === 401
          ? "The wallet signature could not be verified. Tap sign in to request a new signature."
          : typeof body.error === "string"
            ? `Sign-in could not be completed: ${body.error}.`
            : "Sign-in could not be completed. Try again.");
      }
      if (current()) setAuthenticated(true);
    } catch (err) {
      if (current() && !signal.aborted) setError(signInErrorMessage(err, chain));
    } finally {
      if (signing.current === controller) signing.current = null;
      if (current()) {
        setBusy(false);
        setPhase("idle");
      }
    }
  }

  return { authenticated, busy, phase, error, signIn, cancel };
}

export function rememberSolanaAddress(key: string | undefined) {
  if (key) connectedKey = key;
}

export { keyOf as solanaPublicKeyOf };

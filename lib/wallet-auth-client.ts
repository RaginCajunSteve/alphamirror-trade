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
const ACCOUNT_RESYNC_TIMEOUT_MS = 20_000;
// Server challenge TTL is 5 minutes (lib/wallet-auth.ts). Treat a prefetched nonce as fresh for
// at most min(TTL / 2, 2 minutes), and never use one that expires within the signing window.
const NONCE_FRESH_MS = 120_000;
const NONCE_EXPIRY_MARGIN_MS = 60_000;

const SIGN_TIMEOUT_MESSAGE =
  "Timed out waiting for the wallet signature. If no signature prompt appeared, refresh this tab " +
  "(or disconnect and reconnect your wallet) to wake the wallet connection, then tap sign in again.";

type CachedNonce = {
  address: string;
  chain: "evm" | "solana";
  message: string;
  challengeToken: string;
  expiresAt: number;
  fetchedAt: number;
};

/** True when a prefetched challenge belongs to this wallet and is safely inside its validity window. */
export function isFreshNonce(nonce: CachedNonce | null | undefined, address: string, chain: "evm" | "solana", now = Date.now()): boolean {
  if (!nonce || nonce.chain !== chain) return false;
  const same = chain === "evm"
    ? nonce.address.toLowerCase() === address.toLowerCase()
    : nonce.address === address;
  if (!same) return false;
  if (now - nonce.fetchedAt >= NONCE_FRESH_MS) return false;
  return nonce.expiresAt - now > NONCE_EXPIRY_MARGIN_MS;
}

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
  selectedAddress?: string | null;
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

/** Provider says the site is not authorized / has no account (e.g. EIP-1193 4100). */
export function isUnauthorizedProviderError(error: unknown): boolean {
  if (isUserRejection(error)) return false;
  const code = errorCode(error);
  if (code === 4100 || code === "4100") return true;
  const message = error instanceof Error
    ? error.message
    : error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : "";
  return /unauthorized|not authorized|no account|disconnected/i.test(message);
}

function checkSignature(signed: unknown): string {
  if (typeof signed !== "string" || !/^0x[\da-f]+$/i.test(signed)) {
    throw new SignInError("The wallet returned an unexpected signature. Try again.");
  }
  return signed;
}

/**
 * Signs with an injected EIP-1193 provider. `pending` may be a personal_sign request that the
 * click handler already started synchronously (so mobile wallets still see the user gesture).
 * If the provider reports unauthorized/disconnected (e.g. 4100), re-request accounts to wake the
 * wallet bridge, check the account matches, and retry personal_sign once.
 */
async function signWithInjected(
  provider: InjectedEthereum,
  message: string,
  address: string,
  signal: AbortSignal,
  pending?: Promise<unknown>,
): Promise<string> {
  const request = () => provider.request({ method: "personal_sign", params: [utf8ToHex(message), address] });
  try {
    return checkSignature(await withTimeout(pending ?? request(), WALLET_SIGN_TIMEOUT_MS, SIGN_TIMEOUT_MESSAGE, signal));
  } catch (error) {
    if (signal.aborted || !isUnauthorizedProviderError(error)) throw error;
  }
  const accounts = await withTimeout(
    provider.request({ method: "eth_requestAccounts" }),
    ACCOUNT_RESYNC_TIMEOUT_MS,
    "Timed out reconnecting to the wallet. Refresh this tab (or disconnect and reconnect your wallet), then tap sign in again.",
    signal,
  );
  const matches = Array.isArray(accounts) &&
    accounts.some((a) => typeof a === "string" && a.toLowerCase() === address.toLowerCase());
  if (!matches) {
    throw new SignInError("The wallet is connected to a different account. Switch back to the account shown above, then tap sign in again.");
  }
  return checkSignature(await withTimeout(request(), WALLET_SIGN_TIMEOUT_MS, SIGN_TIMEOUT_MESSAGE, signal));
}

/** True when the injected provider synchronously reports a different selected account. */
function injectedIsDifferentAccount(provider: InjectedEthereum, address: string): boolean {
  const selected = provider.selectedAddress;
  return typeof selected === "string" && selected.length > 0 && selected.toLowerCase() !== address.toLowerCase();
}

async function signWithWagmi(
  message: string,
  address: string,
  signMessageAsync: (args: { message: string; account: `0x${string}` }) => Promise<string>,
  signal: AbortSignal,
): Promise<string> {
  return withTimeout(
    signMessageAsync({ message, account: address as `0x${string}` }),
    WALLET_SIGN_TIMEOUT_MS,
    SIGN_TIMEOUT_MESSAGE,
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
  const nonceCache = useRef<CachedNonce | null>(null);
  const prefetching = useRef<Promise<void> | null>(null);

  function prefetchNonce() {
    if (prefetching.current) return prefetching.current;
    if (isFreshNonce(nonceCache.current, address, chain)) return Promise.resolve();
    const controller = new AbortController();
    const query = new URLSearchParams({ address, chain });
    const task = authFetch(`/api/auth/nonce?${query}`, {}, controller.signal)
      .then(async (response) => {
        if (!response.ok) return;
        const body = await readJson(response);
        if (typeof body.message !== "string" || typeof body.challengeToken !== "string") return;
        const expiresAt = typeof body.expiresAt === "number" ? body.expiresAt : Date.now() + 300_000;
        nonceCache.current = { address, chain, message: body.message, challengeToken: body.challengeToken, expiresAt, fetchedAt: Date.now() };
      })
      .catch(() => {})
      .finally(() => { if (prefetching.current === task) prefetching.current = null; });
    prefetching.current = task;
    return task;
  }

  /** Returns and consumes the cached challenge if it is still fresh. */
  function takeNonce(): CachedNonce | null {
    const cached = nonceCache.current;
    nonceCache.current = null;
    return isFreshNonce(cached, address, chain) ? cached : null;
  }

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
    nonceCache.current = null;
    setAuthenticated(false);
    setBusy(true);
    setPhase("checking");
    authFetch("/api/auth/session", {}, controller.signal)
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const session = await readJson(response);
        if (!active) return;
        const ok = session.authenticated === true && session.chain === chain &&
          typeof session.address === "string" &&
          (chain === "evm" ? session.address.toLowerCase() === address.toLowerCase() : session.address === address);
        setAuthenticated(ok);
        // Prefetch the sign-in challenge so the tap can call personal_sign immediately.
        if (!ok) void prefetchNonce();
      })
      .catch(() => {
        if (!active) return;
        setError("Could not check wallet session.");
        void prefetchNonce();
      })
      .finally(() => {
        if (!active) return;
        setBusy(false);
        setPhase("idle");
      });
    return () => {
      controller.abort();
      signing.current?.abort();
      nonceCache.current = null;
      active = false;
      window.removeEventListener(expired, invalidate);
    };
    // prefetchNonce is recreated per render but only closes over address/chain.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, chain]);

  function cancel() {
    if (!signing.current) return;
    attempt.current += 1;
    signing.current.abort();
    signing.current = null;
    setBusy(false);
    setPhase("idle");
    setError("Sign-in cancelled. Tap sign in to try again.");
    nonceCache.current = null;
    void prefetchNonce();
  }

  async function signIn() {
    if (signing.current) return;

    // Start personal_sign synchronously inside the tap handler when a fresh challenge is already
    // cached, so mobile wallet browsers (MetaMask iOS) still treat it as a user gesture.
    let earlyProvider: InjectedEthereum | undefined;
    let earlyNonce: CachedNonce | null = null;
    let earlySign: Promise<unknown> | undefined;
    if (chain === "evm") {
      const provider = injectedEthereum();
      if (provider && !injectedIsDifferentAccount(provider, address) && isFreshNonce(nonceCache.current, address, chain)) {
        earlyNonce = takeNonce();
        if (earlyNonce) {
          earlyProvider = provider;
          try {
            earlySign = Promise.resolve(provider.request({
              method: "personal_sign",
              params: [utf8ToHex(earlyNonce.message), address],
            }));
          } catch (error) {
            earlySign = Promise.reject(error);
          }
          // Mark handled so a later rejection is not reported as unhandled before we await it.
          earlySign.catch(() => {});
        }
      }
    }

    const id = ++attempt.current;
    const current = () => attempt.current === id;
    setBusy(true);
    setPhase("signing");
    setError("");
    const controller = new AbortController();
    signing.current = controller;
    const { signal } = controller;
    let consumed = false;
    try {
      let challenge: CachedNonce;
      if (earlyNonce) {
        challenge = earlyNonce;
      } else {
        // Wait for an in-flight prefetch before issuing another challenge.
        if (prefetching.current) await prefetching.current.catch(() => {});
        const cached = takeNonce();
        if (cached) {
          challenge = cached;
        } else {
          const query = new URLSearchParams({ address, chain });
          const nonce = await authFetch(`/api/auth/nonce?${query}`, {}, signal);
          if (!nonce.ok) {
            const body = await readJson(nonce);
            throw new SignInError(typeof body.error === "string"
              ? `Could not start sign-in: ${body.error}. Try again shortly.`
              : "Could not start sign-in. Try again shortly.");
          }
          const body = await readJson(nonce);
          if (typeof body.message !== "string" || typeof body.challengeToken !== "string") {
            throw new SignInError("Could not start sign-in. Try again shortly.");
          }
          challenge = {
            address, chain, message: body.message, challengeToken: body.challengeToken,
            expiresAt: typeof body.expiresAt === "number" ? body.expiresAt : Date.now() + 300_000,
            fetchedAt: Date.now(),
          };
        }
      }
      consumed = true;
      const { message, challengeToken } = challenge;
      let signature: string;
      if (chain === "evm") {
        const provider = earlyProvider ?? injectedEthereum();
        if (provider && (earlyProvider || !injectedIsDifferentAccount(provider, address))) {
          signature = await signWithInjected(provider, message, address, signal, earlySign);
        } else {
          // No injected provider (e.g. WalletConnect) or it belongs to a different account.
          signature = await signWithWagmi(message, address, signMessageAsync, signal);
        }
      } else {
        const wallet = solanaWallet();
        if (!wallet || keyOf(wallet) !== address) {
          throw new SignInError("The connected Solana wallet changed. Reconnect it and try again.");
        }
        const signed = await withTimeout(
          wallet.signMessage(new TextEncoder().encode(message)),
          WALLET_SIGN_TIMEOUT_MS,
          SIGN_TIMEOUT_MESSAGE,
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
      // A challenge is single-use from the client's perspective; prepare the next tap.
      if (consumed && current()) {
        nonceCache.current = null;
        void prefetchNonce();
      }
    }
  }

  return { authenticated, busy, phase, error, signIn, cancel };
}

export function rememberSolanaAddress(key: string | undefined) {
  if (key) connectedKey = key;
}

export { keyOf as solanaPublicKeyOf };

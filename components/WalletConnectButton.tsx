"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { createPortal } from "react-dom";
import { useAccount, useConnect, useDisconnect, type Connector } from "wagmi";
import { formatAddress } from "@/lib/scoring";
import { LegalNotice } from "@/components/LegalNotice";
import { ConnectSolana } from "@/components/WalletGate";
import { useWalletAddress } from "@/lib/wallet-auth-client";
import {
  buildEvmPickerOptions,
  detectInAppWalletBrowser,
  detectMobile,
  type PickerOption,
} from "@/lib/wallet-picker";

const METAMASK_URL = "https://metamask.io/download/";

type EthereumWindow = Window & { ethereum?: unknown };

function hasInjectedEvm(): boolean {
  return typeof window !== "undefined" && Boolean((window as EthereumWindow).ethereum);
}

function hasInjectedSolana(): boolean {
  if (typeof window === "undefined") return false;
  const w = window as Window & { solana?: unknown; phantom?: unknown; solflare?: unknown; backpack?: unknown };
  return Boolean(w.solana || w.phantom || w.solflare || w.backpack);
}

function isMobileBrowser(): boolean {
  if (typeof navigator === "undefined" || typeof window === "undefined") return false;
  const coarse = typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
  return detectMobile(navigator.userAgent, coarse, window.innerWidth);
}

function isRejection(err: unknown): boolean {
  if (!err) return false;
  const e = err as { code?: unknown; message?: unknown; name?: unknown };
  if (e.code === 4001) return true;
  const msg = typeof e.message === "string" ? e.message.toLowerCase() : "";
  return msg.includes("rejected") || msg.includes("reset") || msg.includes("closed");
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return "Connection failed. Try again.";
}

function WalletIcon({ icon, label }: { icon?: string; label: string }) {
  if (icon) {
    return (
      // Wallet icons are data: URIs announced over EIP-6963 (or https URLs); next/image is not needed.
      // eslint-disable-next-line @next/next/no-img-element
      <img src={icon} alt="" aria-hidden="true" className="h-6 w-6 shrink-0 rounded-md" width={24} height={24} />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-surface-2 text-[10px] font-semibold text-muted"
    >
      {label.slice(0, 1).toUpperCase()}
    </span>
  );
}

/**
 * EVM wallet picker: every browser wallet wagmi discovers over EIP-6963 (Rabby,
 * Coinbase Wallet, Trust Wallet, OKX Wallet, MetaMask, ...), with MetaMask and a
 * generic Browser Wallet fallback, plus WalletConnect (QR on desktop, wallet deep
 * links on mobile). WalletConnect is listed first on mobile outside in-app wallet browsers.
 */
export function EvmWalletPicker({
  onConnected,
  }: {
  onConnected?: () => void;
}) {
  const { connectAsync, connectors, isPending, variables } = useConnect();
  const [error, setError] = useState<string | null>(null);
  const [injected, setInjected] = useState<boolean | null>(null);
  const [mobile, setMobile] = useState(false);
  const [inAppBrowser, setInAppBrowser] = useState(false);
  const [pendingId, setPendingId] = useState<string | null>(null);
  // WalletConnect is registered only in the browser (see lib/wagmi-config.ts), so the
  // connector list differs between SSR and the first client render. Keep a stable
  // placeholder until mount so /dashboard and EVM /copy pages hydrate cleanly.
  const [pickerReady, setPickerReady] = useState(false);

  useEffect(() => {
    setPickerReady(true);
    // Extensions can announce (EIP-6963) or inject shortly after hydration.
    const refresh = () => {
      const hasEvm = hasInjectedEvm();
      const isMobile = isMobileBrowser();
      setInjected(hasEvm);
      setMobile(isMobile);
      setInAppBrowser(
        detectInAppWalletBrowser(navigator.userAgent, isMobile, hasEvm || hasInjectedSolana()),
      );
    };
    refresh();
    window.addEventListener("eip6963:announceProvider", refresh);
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    const id = window.setInterval(refresh, 1000);
    const stop = window.setTimeout(() => window.clearInterval(id), 5000);
    return () => {
      window.removeEventListener("eip6963:announceProvider", refresh);
      window.clearInterval(id);
      window.clearTimeout(stop);
    };
  }, []);

  async function pick(connector: Connector | undefined, label: string) {
    setError(null);
    if (!connector) {
      setError(`${label} is not available right now. Try another option.`);
      return;
    }
    setPendingId(connector.uid ?? connector.id);
    try {
      await connectAsync({ connector });
      onConnected?.();
    } catch (err) {
      if (isRejection(err)) setError("Connection cancelled.");
      else setError(`Could not connect ${label}: ${errorMessage(err)}`);
    } finally {
      setPendingId(null);
    }
  }

  const busy = isPending || pendingId !== null;
  const activeConnector = variables?.connector as Connector | undefined;
  const activeId = pendingId ?? activeConnector?.uid ?? activeConnector?.id;
  const row =
    "flex w-full items-center justify-between gap-3 rounded-lg border border-border px-4 py-3 text-left text-sm hover:border-accent/60 transition-colors disabled:opacity-50";

  if (!pickerReady) {
    return (
      <div className="space-y-2" aria-busy="true" data-wallet-picker="pending">
        <div className="h-[46px] animate-pulse rounded-lg border border-border bg-surface-2" />
        <div className="h-[46px] animate-pulse rounded-lg border border-border bg-surface-2" />
      </div>
    );
  }

  const options: PickerOption<Connector>[] = buildEvmPickerOptions<Connector>({
    connectors,
    hasInjected: injected,
    mobile,
    inAppBrowser,
  });
  const discoveredCount = options.filter((o) => o.kind === "discovered").length;

  return (
    <div className="space-y-2">
      {options.map((o) => {
        const optionId = o.connector.uid ?? o.connector.id;
        return (
          <button
            key={o.key}
            type="button"
            data-wallet-option={o.kind === "discovered" ? `discovered:${o.connector.id}` : o.key}
            data-wallet-kind={o.kind}
            disabled={busy}
            onClick={() => {
              void pick(o.connector, o.label);
            }}
            className={row}
          >
            <span className="flex min-w-0 items-center gap-3">
              <WalletIcon icon={o.icon} label={o.label} />
              <span className="truncate font-medium">{o.label}</span>
            </span>
            <span className="shrink-0 text-xs text-muted">
              {busy && activeId === optionId ? "Connecting…" : o.hint}
            </span>
          </button>
        );
      })}
      {injected === false && discoveredCount === 0 && (
        <p className="text-xs text-muted">
          No browser wallet detected.{" "}
          <a href={METAMASK_URL} target="_blank" rel="noopener noreferrer" className="underline">
            Get MetaMask
          </a>{" "}
          or use WalletConnect to connect a mobile wallet.
        </p>
      )}
      {error && (
        <p role="alert" className="text-xs text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}

/** Solana section of the header connect dialog. Reuses the existing injected Solana connect flow. */
function SolanaConnectSection({ onConnected }: { onConnected: () => void }) {
  useEffect(() => {
    const onConnectedEvent = () => onConnected();
    window.addEventListener("solana-connected", onConnectedEvent);
    return () => window.removeEventListener("solana-connected", onConnectedEvent);
  }, [onConnected]);
  return (
    <div className="mt-4 border-t border-border pt-3" data-wallet-section="solana">
      <p className="text-xs font-medium uppercase tracking-wide text-muted">Solana</p>
      <ConnectSolana />
    </div>
  );
}

function shortSolana(address: string): string {
  return address.length > 12 ? `${address.slice(0, 4)}…${address.slice(-4)}` : address;
}

export function WalletConnectButton() {
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const { address, isConnected } = useAccount();
  const walletAddress = useWalletAddress();
  const { disconnect } = useDisconnect();
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => setMounted(true), []);

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    dialogRef.current?.querySelector<HTMLButtonElement>("button[data-wallet-option]")?.focus();
    return () => window.removeEventListener("keydown", onKey);
  }, [open, close]);

  useEffect(() => {
    if (isConnected) setOpen(false);
  }, [isConnected]);

  if (!mounted) {
    return (
      <div className="h-9 w-28 animate-pulse rounded-lg bg-surface-2" aria-hidden />
    );
  }

  if (isConnected && address) {
    return (
      <div className="flex items-center gap-3">
        <span className="inline-flex items-center" title="Wallet connected">
          <span className="h-2 w-2 rounded-full bg-accent" aria-hidden="true" />
          <span className="ml-1 rounded-full border border-border px-1.5 text-xs">EVM</span>
        </span>
        <Link
          href="/dashboard"
          className="hidden rounded-full border border-border px-3 py-1.5 text-xs font-mono text-muted sm:inline"
        >
          {formatAddress(address)}
        </Link>
        <button
          type="button"
          onClick={() => disconnect()}
          className="rounded-lg border border-border px-3 py-1.5 text-sm hover:border-accent/50 transition-colors"
        >
          Disconnect
        </button>
      </div>
    );
  }

  const solanaAddress =
    walletAddress && !/^0x[\da-f]{40}$/i.test(walletAddress) ? walletAddress : undefined;

  if (solanaAddress) {
    // Solana sessions are owned by the injected wallet; offer the dashboard rather than a wagmi disconnect.
    return (
      <div className="flex items-center gap-3" data-connected-chain="solana">
        <span className="inline-flex items-center" title="Solana wallet connected">
          <span className="h-2 w-2 rounded-full bg-accent" aria-hidden="true" />
          <span className="sr-only">Solana wallet connected</span>
        </span>
        <Link
          href="/dashboard"
          className="rounded-full border border-border px-3 py-1.5 text-xs font-mono text-muted"
        >
          {shortSolana(solanaAddress)}
        </Link>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-foreground hover:bg-accent/90 transition-colors disabled:opacity-50"
      >
        Connect wallet
      </button>
      {open && createPortal(
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 px-4"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) close();
          }}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            className="max-h-[90vh] w-full max-w-sm overflow-y-auto rounded-xl border border-border bg-surface p-5 shadow-xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 id={titleId} className="text-lg font-semibold">
                Connect wallet
              </h2>
              <button
                type="button"
                onClick={close}
                aria-label="Close"
                className="rounded-md px-2 py-1 text-muted hover:text-foreground"
              >
                ✕
              </button>
            </div>
            <p className="mb-2 text-xs font-medium uppercase tracking-wide text-muted">EVM</p>
            <EvmWalletPicker onConnected={close} />
            <SolanaConnectSection onConnected={close} />
            <LegalNotice action="connecting your wallet" className="mt-3 border-t border-border pt-3" />
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

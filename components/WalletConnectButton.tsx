"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { createPortal } from "react-dom";
import { useAccount, useConnect, useDisconnect, type Connector } from "wagmi";
import { formatAddress } from "@/lib/scoring";
import { LegalNotice } from "@/components/LegalNotice";

const METAMASK_URL = "https://metamask.io/download/";

type EthereumWindow = Window & { ethereum?: unknown };

function hasInjectedEvm(): boolean {
  return typeof window !== "undefined" && Boolean((window as EthereumWindow).ethereum);
}

function isMobileBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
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

/**
 * EVM wallet picker: MetaMask, Browser Wallet (any injected EIP-1193 wallet),
 * and WalletConnect (QR on desktop, wallet deep links on mobile).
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
  const [pendingId, setPendingId] = useState<string | null>(null);

  useEffect(() => {
    setInjected(hasInjectedEvm());
    setMobile(isMobileBrowser());
  }, []);

  const metaMaskConnector = connectors.find((c) => c.id === "metaMask" || c.id === "metaMaskSDK");
  const injectedConnector = connectors.find((c) => c.id === "injected");
  const wcConnector = connectors.find((c) => c.id === "walletConnect");

  async function pick(connector: Connector | undefined, label: string) {
    setError(null);
    if (!connector) {
      setError(`${label} is not available right now. Try another option.`);
      return;
    }
    setPendingId(connector.id);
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
  const activeId = pendingId ?? (variables?.connector as Connector | undefined)?.id;
  const row =
    "flex w-full items-center justify-between rounded-lg border border-border px-4 py-3 text-left text-sm hover:border-accent/60 transition-colors disabled:opacity-50";

  const options: { key: string; label: string; hint: string; connector: Connector | undefined; show: boolean }[] = [
    {
      key: "metamask",
      label: "MetaMask",
      hint: injected ? "Browser extension" : "Install extension",
      connector: metaMaskConnector,
      show: true,
    },
    {
      key: "injected",
      label: "Browser Wallet",
      hint: "Any installed wallet extension",
      connector: injectedConnector,
      show: injected !== false,
    },
    {
      key: "walletConnect",
      label: "WalletConnect",
      hint: mobile ? "Open your wallet app" : "Scan with your phone",
      connector: wcConnector,
      show: true,
    },
  ];

  return (
    <div className="space-y-2">
      {options
        .filter((o) => o.show)
        .map((o) => (
          <button
            key={o.key}
            type="button"
            data-wallet-option={o.key}
            disabled={busy}
            onClick={() => {
              void pick(o.connector, o.label);
            }}
            className={row}
          >
            <span className="font-medium">{o.label}</span>
            <span className="text-xs text-muted">
              {busy && activeId === o.connector?.id ? "Connecting…" : o.hint}
            </span>
          </button>
        ))}
      {injected === false && (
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

export function WalletConnectButton() {
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  const { address, isConnected } = useAccount();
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
          <span className="sr-only">Wallet connected</span>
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
            className="w-full max-w-sm rounded-xl border border-border bg-surface p-5 shadow-xl"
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
            <EvmWalletPicker onConnected={close} />
            <p className="mt-4 text-xs text-muted">
              Using Solana? Connect Phantom, Solflare or Backpack from the Dashboard or a wallet&apos;s copy page.
            </p>
            <LegalNotice action="connecting your wallet" className="mt-3 border-t border-border pt-3" />
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

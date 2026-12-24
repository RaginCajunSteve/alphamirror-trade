"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { DisclaimerBanner } from "@/components/DisclaimerBanner";
import { LeaderboardTable } from "@/components/LeaderboardTable";
import { IndexerBadge } from "@/components/IndexerBadge";
import { ShareBar } from "@/components/ShareBar";
import { MIN_VOLUME_USD } from "@/lib/indexer/constants";
import type { Chain, Window } from "@/lib/types";
import type { LeaderboardResponse } from "@/lib/indexer/leaderboard";

const windows: Window[] = ["30d", "90d", "180d"];
const chainFilters: Array<{ key: "all" | Chain; label: string }> = [
  { key: "all", label: "All chains" },
  { key: "solana", label: "Solana" },
  { key: "tron", label: "TRON" },
  { key: "xrpl", label: "XRPL" },
  { key: "stellar", label: "Stellar" },
  { key: "base", label: "Base" },
  { key: "ethereum", label: "Ethereum" },
  { key: "arbitrum", label: "Arbitrum" },
  { key: "polygon", label: "Polygon" },
  { key: "optimism", label: "Optimism" },
  { key: "bsc", label: "BSC" },
  { key: "avalanche", label: "Avalanche" },
  { key: "unichain", label: "Unichain" },
  { key: "linea", label: "Linea" },
  { key: "scroll", label: "Scroll" },
];

const CLIENT_CACHE_TTL_MS = 2 * 60_000;
const clientLeaderboardCache = new Map<
  Window,
  { data: LeaderboardResponse; fetchedAt: number }
>();

const API_BASE =
  (typeof window !== "undefined" &&
    ((window as unknown) as { __NEXT_DATA__?: { env?: { NEXT_PUBLIC_API_BASE?: string } } }).__NEXT_DATA__?.env?.NEXT_PUBLIC_API_BASE) ||
  process.env.NEXT_PUBLIC_API_BASE ||
  "";

async function fetchLeaderboard(window: Window): Promise<LeaderboardResponse> {
  const url = API_BASE
    ? `${API_BASE.replace(/\/$/, "")}/api/leaderboard?window=${window}`
    : `/api/leaderboard?window=${window}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error("Failed to load leaderboard");
  const payload = (await res.json()) as LeaderboardResponse;
  clientLeaderboardCache.set(window, { data: payload, fetchedAt: Date.now() });
  return payload;
}

export default function LeaderboardClient() {
  const [currentWindow, setCurrentWindow] = useState<Window>("90d");
  const [chainFilter, setChainFilter] = useState<"all" | Chain>("all");
  const [data, setData] = useState<LeaderboardResponse | null>(() => {
    return clientLeaderboardCache.get("90d")?.data ?? null;
  });
  const [loading, setLoading] = useState(() => !clientLeaderboardCache.has("90d"));
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqIdRef = useRef(0);

  const loadWindow = (w: Window) => {
    const cached = clientLeaderboardCache.get(w);
    const isFresh = cached && Date.now() - cached.fetchedAt < CLIENT_CACHE_TTL_MS;

    if (cached) {
      setData(cached.data);
      setError(null);
      setLoading(false);
      if (isFresh) {
        setUpdating(false);
        return;
      }
      // Stale client cache: keep rendering immediately and refresh in background
      setUpdating(true);
    } else {
      // Cold window: keep previous table visible while updating, or show skeleton on very first load
      setUpdating(Boolean(data));
      if (!data) setLoading(true);
    }

    const myReqId = ++reqIdRef.current;
    fetchLeaderboard(w)
      .then((d) => {
        if (myReqId !== reqIdRef.current) return;
        setData(d);
        setError(null);
      })
      .catch((e) => {
        if (myReqId !== reqIdRef.current) return;
        setError(e instanceof Error ? e.message : "Failed to load leaderboard");
      })
      .finally(() => {
        if (myReqId !== reqIdRef.current) return;
        setLoading(false);
        setUpdating(false);
      });
  };

  useEffect(() => {
    const params = new URLSearchParams(
      ((globalThis as unknown) as { location?: { search?: string } }).location?.search || "",
    );
    const raw = params.get("window") as Window | null;
    const initial = windows.includes(raw as Window) ? (raw as Window) : "90d";
    const rawChain = params.get("chain")?.toLowerCase() ?? "all";
    const matchedChain = rawChain === "blast"
      ? "all"
      : (chainFilters.find((f) => f.key === rawChain)?.key ?? "all");
    setCurrentWindow(initial);
    setChainFilter(matchedChain);
    loadWindow(initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const changeWindow = (w: Window) => {
    if (w === currentWindow && data && !updating) return;
    setCurrentWindow(w);
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      url.searchParams.set("window", w);
      window.history.replaceState({}, "", url.toString());
    }
    loadWindow(w);
  };

  const displayWindow = data?.window ?? currentWindow;

  const chainCounts = new Map<Chain, number>();
  if (data) {
    for (const w of data.wallets) {
      for (const c of w.chainsActive) {
        chainCounts.set(c, (chainCounts.get(c) ?? 0) + 1);
      }
    }
  }
  const visibleChainFilters = data
    ? chainFilters.filter(
        (f) => f.key === "all" || (chainCounts.get(f.key) ?? 0) > 0 || f.key === chainFilter,
      )
    : chainFilters;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold">Top ROI leaderboard</h1>
        <p className="mt-2 text-muted">
          {data ? `${data.wallets.length} ranked wallets` : "Ranked wallets"} by return on investment. Requires ≥5 closed USD-denominated
          trades, ≥${MIN_VOLUME_USD} volume, and positive ROI in the selected window.
        </p>
        <p className="mt-1 text-sm text-accent">
          Solana, TRON (TronLink + SunSwap V2), XRPL (Crossmark, GemWallet, Xaman; live validator feed), Ethereum, Avalanche, BSC &amp; Optimism wallets can be mirrored non-custodially with client-signed swaps — you sign every transaction in your own wallet.
          Connect wallet on the <Link href="/dashboard" className="underline">dashboard</Link> to see pending mirrors.
          Use support chat to request more Solana wallets be tracked.
        </p>
      </div>

      {data && (
        <IndexerBadge
          source={data.source}
          live={data.wallets.some((w) => w.enrichment?.live)}
          enrichedAt={data.enrichedAt}
          scoredAt={data.scoredAt}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          {windows.map((w) => (
            <button
              key={w}
              type="button"
              onClick={() => changeWindow(w)}
              className={`rounded-lg border px-4 py-2 text-sm transition-colors ${
                currentWindow === w
                  ? "border-accent bg-accent/10 text-accent"
                  : "border-border text-muted hover:text-foreground"
              }`}
            >
              {w}
            </button>
          ))}
          {updating && (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent/10 px-2.5 py-1 text-xs text-accent">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
              Updating…
            </span>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {visibleChainFilters.map((f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => {
                setChainFilter(f.key);
                if (typeof window !== "undefined") {
                  const url = new URL(window.location.href);
                  if (f.key === "all") url.searchParams.delete("chain");
                  else url.searchParams.set("chain", f.key);
                  window.history.replaceState({}, "", url.toString());
                }
              }}
              className={`rounded-lg border px-3 py-1.5 text-xs transition-colors ${
                chainFilter === f.key
                  ? "border-accent bg-accent/10 text-accent"
                  : "border-border text-muted hover:text-foreground"
              }`}
            >
              {f.label}
              {data && f.key !== "all" && (chainCounts.get(f.key) ?? 0) > 0 ? (
                <span className="ml-1.5 text-xs opacity-75">({chainCounts.get(f.key)})</span>
              ) : null}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="rounded border border-red-500/30 p-4 text-red-400">
          Error loading data: {error}. Is NEXT_PUBLIC_API_BASE set?
        </div>
      )}

      {loading && !data && (
        <div className="overflow-hidden rounded-xl border border-border bg-surface">
          <div className="h-11 border-b border-border bg-surface-2" />
          <div className="divide-y divide-border/50">
            {Array.from({ length: 8 }).map((_, idx) => (
              <div key={idx} className="flex items-center justify-between gap-4 px-4 py-3.5 animate-pulse">
                <div className="h-4 w-6 rounded bg-surface-2" />
                <div className="h-4 w-32 rounded bg-surface-2" />
                <div className="h-4 w-36 rounded bg-surface-2" />
                <div className="h-4 w-16 rounded bg-surface-2" />
                <div className="h-4 w-14 rounded bg-surface-2" />
                <div className="h-7 w-14 rounded-lg bg-surface-2" />
              </div>
            ))}
          </div>
        </div>
      )}

      {data && data.wallets.length === 0 && (
        <div className="rounded-2xl border border-border bg-surface p-8 text-center">
          <p className="text-lg font-medium">No qualifying wallets yet</p>
          <p className="mt-2 text-sm text-muted">
            The indexer scans hundreds of live traders daily. Wallets need measurable
            stable/WETH/BTC round-trips with positive ROI — no seed data, no filler.
          </p>
          {data.scoredAt && (
            <p className="mt-4 text-xs text-muted">
              Last scan: {new Date(data.scoredAt).toUTCString()}
            </p>
          )}
        </div>
      )}

      {data && data.wallets.length > 0 && (
        <div className={`transition-opacity duration-150 ${updating ? "opacity-65" : "opacity-100"}`}>
          <LeaderboardTable
            wallets={
              chainFilter === "all"
                ? data.wallets
                : data.wallets.filter((w) => w.chainsActive.includes(chainFilter))
            }
            window={displayWindow}
          />
        </div>
      )}
      <ShareBar kind="leaderboard" path="/leaderboard" chain={chainFilter === "all" ? null : chainFilter} />
      <DisclaimerBanner compact />
    </div>
  );
}

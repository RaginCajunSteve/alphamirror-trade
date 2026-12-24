import Link from "next/link";
import { notFound } from "next/navigation";
import { DisclaimerBanner } from "@/components/DisclaimerBanner";
import fs from "fs";
import path from "path";
import { EquityCurveChart } from "@/components/EquityCurveChart";
import { IndexerBadge } from "@/components/IndexerBadge";
import { StrategyPlaybook } from "@/components/StrategyPlaybook";
import { SolanaWalletView } from "@/components/SolanaWalletView";
import { TronWalletView } from "@/components/TronWalletView";
import { StellarWalletView } from "@/components/StellarWalletView";
import { detectAddressChain, isSolanaAddress, isStellarAddress, isTronAddress, isXrplAddress } from "@/lib/validation";
import { isBurnAddress } from "@/lib/indexer/shared/burn-addresses.mjs";
import { chainLabels } from "@/lib/seed-data";
import { getWalletPageData } from "@/lib/indexer/leaderboard";
import { findBinanceBscWallet } from "@/lib/indexer/binance-bsc-leaderboard";
import { getBinanceHoldings } from "@/lib/indexer/binance-wallet-holdings";
import { BinanceHoldingsCard } from "@/components/BinanceHoldingsCard";
import { getWalletTransferHistory } from "@/lib/indexer/wallet-transfer-history";
import { WalletTransferHistory } from "@/components/WalletTransferHistory";
import { getAlchemyPortfolio } from "@/lib/indexer/alchemy-portfolio";
import { AlchemyHoldingsCard } from "@/components/AlchemyHoldingsCard";
import { getDataContext } from "@/lib/data-adapter";
import { formatAddress, formatPct } from "@/lib/scoring";
import { ShareBar } from "@/components/ShareBar";
import { walletMetadata } from "@/lib/share";

function formatRiskAdj(s: { riskAdjRoi: number; tradeCount: number }): string {
  // Fewer than 2 closed trades: no observable drawdown, so risk-adjusted ROI is not meaningful.
  if (!Number.isFinite(s.riskAdjRoi) || s.tradeCount < 2) return "—";
  return `${s.riskAdjRoi.toFixed(2)}x`;
}
import type { Metadata } from "next";
import type { Window } from "@/lib/types";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ address: string }>;
}): Promise<Metadata> {
  const { address } = await params;
  if (!detectAddressChain(address) || isBurnAddress(address) || address.trim().toLowerCase() === "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee") notFound();
  return walletMetadata(address);
}

// Render on request so the Binance Web3 holdings card can read the KV snapshot filled by the sync job.
export const dynamic = "force-dynamic";

export async function generateStaticParams() {
  try {
    const dataDir = path.join(process.cwd(), "data");
    const eliteRaw = JSON.parse(fs.readFileSync(path.join(dataDir, "leaderboard-elite.json"), "utf8"));
    const candsRaw = JSON.parse(fs.readFileSync(path.join(dataDir, "leaderboard-candidates.json"), "utf8"));

    const eliteAddrs = (eliteRaw.wallets || eliteRaw || []).map((w: { address?: string }) => w.address).filter(Boolean) as string[];
    const candAddrs = (candsRaw.wallets || candsRaw || []).slice(0, 20).map((w: { address?: string }) => w.address).filter(Boolean) as string[];

    const all = Array.from(new Set([...eliteAddrs, ...candAddrs]));
    return all.map((address) => ({ address }));
  } catch {
    return [];
  }
}

export default async function WalletPage({
  params,
}: {
  params: Promise<{ address: string }>;
}) {
  const { address } = await params;
  if (!detectAddressChain(address) || isBurnAddress(address) || address.trim().toLowerCase() === "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee") notFound();
  if (isStellarAddress(address)) {
    return (
      <div className="space-y-8">
        <ShareBar kind="wallet" path={`/wallet/${encodeURIComponent(address)}`} address={address} chain="stellar" />
        <StellarWalletView address={address} />
        <DisclaimerBanner compact />
      </div>
    );
  }
  if (isTronAddress(address)) {
    return (
      <div className="space-y-8">
        <ShareBar kind="wallet" path={`/wallet/${encodeURIComponent(address)}`} address={address} chain="tron" />
        <TronWalletView address={address} />
        <DisclaimerBanner compact />
      </div>
    );
  }
  if (isSolanaAddress(address)) {
    return (
      <div className="space-y-8">
        <ShareBar kind="wallet" path={`/wallet/${encodeURIComponent(address)}`} address={address} chain="solana" />
        <SolanaWalletView address={address} />
        <BinanceHoldingsCard
          data={await getBinanceHoldings(address, ["solana"], await getDataContext())}
        />
        <DisclaimerBanner compact />
      </div>
    );
  }
  let pageData = await getWalletPageData(address);
  if (!pageData) {
    // BSC wallets discovered from the Binance Web3 on-chain leaderboard are not stored by the indexer.
    const binanceWallet = await findBinanceBscWallet(address, await getDataContext());
    if (binanceWallet) {
      pageData = {
        wallet: binanceWallet,
        source: "indexer-live",
        enrichedAt: new Date().toISOString(),
        scoredAt: null,
        cacheStatus: "hit",
      };
    }
  }
  if (!pageData) notFound();

  const { wallet, source, enrichedAt, scoredAt } = pageData;
  const score = wallet.scores["90d"];
  const windows: Window[] = ["30d", "90d", "180d"];
  const chains = wallet.chainsActive ?? [];
  const isXrpl = chains.includes("xrpl") || isXrplAddress(wallet.address);
  const isNonEvm = isXrpl || chains.some((c) => c === "tron" || c === "solana");
  // Some sources (e.g. XRPL/TRON discovery) store one observed snapshot for every window.
  const fingerprint = (w: Window) => {
    const s = wallet.scores[w];
    return [s.riskAdjRoi, s.roi, s.maxDrawdown, s.winRate, s.tradeCount, s.volumeUsd].join("|");
  };
  const sameAcrossWindows = new Set(windows.map(fingerprint)).size === 1;
  const chainNames = chains.map((c) => chainLabels[c] ?? c).join(", ");
  const observedTrades = wallet.scores["90d"].tradeCount;
  const dataCtx = await getDataContext();
  // These lookups are independent network calls; run them concurrently so the streamed
  // page finishes in about the time of the slowest one instead of their sum.
  // Promise.all keeps the previous error behavior: if a lookup rejects, the page still fails.
  const [binanceHoldings, transferHistory, alchemyHoldings] = await Promise.all([
    getBinanceHoldings(wallet.address, chains, dataCtx),
    isNonEvm
      ? Promise.resolve(null)
      : getWalletTransferHistory(wallet.address, chains, dataCtx),
    isNonEvm
      ? Promise.resolve(null)
      : getAlchemyPortfolio(wallet.address, chains, dataCtx),
  ]);

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <p className="text-sm text-muted">Elite wallet</p>
          <h1 className="mt-1 font-mono text-2xl font-bold">{formatAddress(wallet.address)}</h1>
          <p className="mt-2 text-muted">{wallet.strategy.archetype}</p>
        </div>
        <Link
          href={`/copy/${wallet.address}`}
          className="rounded-xl bg-accent px-5 py-2.5 font-medium text-accent-foreground hover:bg-accent/90"
        >
          Copy this strategy
        </Link>
      </div>

      <IndexerBadge
        source={source}
        live={wallet.enrichment.live}
        enrichedAt={enrichedAt}
        scoredAt={scoredAt}
      />

      <EquityCurveChart points={wallet.equityCurve["90d"]} window="90d" />

      {isXrpl && (
        <p className="rounded-lg border border-amber-400/30 bg-amber-400/5 px-3 py-2 text-xs text-amber-200" data-testid="xrpl-activity-estimate-note">
          XRPL stats: ROI, risk-adjusted ROI, win rate and drawdown shown here are activity-based estimates derived from
          observed XRPL DEX trade counts and volume. They are not measured profit-and-loss or realized win rates.
        </p>
      )}

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {sameAcrossWindows ? (
          <div className="rounded-xl border border-border bg-surface p-4 sm:col-span-2 lg:col-span-3">
            <p className="text-xs text-muted">Observed history · risk-adj ROI</p>
            <p className="mt-1 text-xl font-semibold text-accent">
              {formatRiskAdj(score)}
            </p>
            <p className="mt-1 text-xs text-muted">
              ROI {formatPct(score.roi)} · DD {formatPct(score.maxDrawdown)}
            </p>
            <p className="mt-2 text-xs text-muted">
              One observed snapshot is available for this wallet, so the 30d, 90d, and 180d windows
              show the same figures. Separate per-window history is not available yet.
            </p>
          </div>
        ) : windows.map((w) => {
          const s = wallet.scores[w];
          return (
            <div key={w} className="rounded-xl border border-border bg-surface p-4">
              <p className="text-xs text-muted">{w} risk-adj ROI</p>
              <p className="mt-1 text-xl font-semibold text-accent">
                {formatRiskAdj(s)}
              </p>
              <p className="mt-1 text-xs text-muted">
                ROI {formatPct(s.roi)} · DD {formatPct(s.maxDrawdown)}
              </p>
            </div>
          );
        })}
        <div className="rounded-xl border border-border bg-surface p-4">
          <p className="text-xs text-muted">90d win rate</p>
          <p className="mt-1 text-xl font-semibold">{formatPct(score.winRate)}</p>
        </div>
        <div className="rounded-xl border border-border bg-surface p-4">
          <p className="text-xs text-muted">
            {isXrpl
              ? "XRPL DEX trades (observed)"
              : isNonEvm
                ? `${chainNames || "DEX"} swaps (observed)`
                : "Closed trades (90d score)"}
          </p>
          <p className="mt-1 text-xl font-semibold">
            {isNonEvm
              ? observedTrades > 0
                ? observedTrades.toLocaleString()
                : "—"
              : observedTrades > 0
                ? observedTrades.toLocaleString()
                : "—"}
          </p>
        </div>
      </div>

      {!isNonEvm && wallet.enrichment.swapActivity.length > 0 && (
        <div className="rounded-xl border border-border bg-surface p-4">
          <p className="text-sm font-medium">
            Live indexer scan
          </p>
          <div className="mt-3 flex flex-wrap gap-3">
            {wallet.enrichment.swapActivity.map((s) => (
              <span key={s.chain} className="rounded-lg border border-border px-3 py-1.5 text-xs">
                {s.chain}: {s.dexSwaps == null ? "—" : s.dexSwaps} DEX swaps · {s.recentTransfers == null ? "—" : s.recentTransfers} moves ·{" "}
                {s.blocksScanned.toLocaleString()} blocks
                {s.error ? ` · ${s.error}` : ""}
              </span>
            ))}
          </div>
        </div>
      )}

      <WalletTransferHistory history={transferHistory} />

      <AlchemyHoldingsCard data={alchemyHoldings} />

      <BinanceHoldingsCard data={binanceHoldings} />

      <StrategyPlaybook strategy={wallet.strategy} />

      <ShareBar kind="wallet" path={`/wallet/${encodeURIComponent(wallet.address)}`} address={wallet.address} chain={chains.length === 1 ? chains[0] : null} />

      <DisclaimerBanner compact />
    </div>
  );
}

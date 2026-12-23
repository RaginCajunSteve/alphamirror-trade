import Link from "next/link";
import type { EnrichedWallet } from "@/lib/indexer/leaderboard";
import type { EliteWallet, Window } from "@/lib/types";
import { formatAddress, formatPct } from "@/lib/scoring";
import { chainLabels } from "@/lib/seed-data";
import { isXrplAddress } from "@/lib/validation";

type RowWallet = EliteWallet | EnrichedWallet;

function isEnriched(w: RowWallet): w is EnrichedWallet {
  return "enrichment" in w;
}

export function LeaderboardTable({
  wallets,
  window,
}: {
  wallets: RowWallet[];
  window: Window;
}) {
  const hasXrpl = wallets.some((w) => w.chainsActive?.includes("xrpl") || isXrplAddress(w.address));
  const isXrplRow = (w: RowWallet) => Boolean(w.chainsActive?.includes("xrpl")) || isXrplAddress(w.address);
  return (
    <div className="space-y-2">
    {hasXrpl && (
      <p className="rounded-lg border border-amber-400/30 bg-amber-400/5 px-3 py-2 text-xs text-amber-200" data-testid="xrpl-activity-estimate-note">
        XRPL rows: ROI, win rate and drawdown are activity-based estimates derived from observed XRPL DEX trade counts and volume.
        They are not measured profit-and-loss or realized win rates.
      </p>
    )}
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full min-w-[800px] text-left text-sm">
        <thead className="border-b border-border bg-surface-2 text-muted">
          <tr>
            <th className="px-4 py-3 font-medium">#</th>
            <th className="px-4 py-3 font-medium">Wallet</th>
            <th className="px-4 py-3 font-medium">Strategy</th>
            <th className="px-4 py-3 font-medium">ROI</th>
            <th className="px-4 py-3 font-medium">Win rate</th>
            <th className="px-4 py-3 font-medium">DEX / moves</th>
            <th className="px-4 py-3 font-medium">Chains</th>
            <th className="px-4 py-3 font-medium"></th>
          </tr>
        </thead>
        <tbody>
          {wallets.map((wallet, i) => {
            const score = wallet.scores[window];
            const txLabel = isEnriched(wallet)
              ? wallet.enrichment.dexSwapCount > 0
                ? `${wallet.enrichment.dexSwapCount} swaps`
                : wallet.enrichment.recentTransferCount > 0
                  ? `${wallet.enrichment.recentTransferCount} moves`
                  : wallet.enrichment.swapErrors.length > 0
                    ? "RPC limited"
                    : wallet.enrichment.live
                      ? wallet.enrichment.totalTxCount > 0
                        ? `${wallet.enrichment.totalTxCount.toLocaleString()} txs`
                        : "0 activity"
                      : "—"
              : "—";
            return (
              <tr
                key={wallet.address}
                className="border-b border-border/50 hover:bg-surface-2/50 transition-colors"
              >
                <td className="px-4 py-3 text-muted">{i + 1}</td>
                <td className="px-4 py-3 font-mono">
                  <Link
                    href={`/wallet/${wallet.address}`}
                    prefetch={false}
                    className="text-accent hover:underline"
                  >
                    {formatAddress(wallet.address)}
                  </Link>
                </td>
                <td className="px-4 py-3">{wallet.strategy.archetype}</td>
                <td className="px-4 py-3 font-medium text-accent">
                  {score.roi.toFixed(2)}x
                  {isXrplRow(wallet) && <span className="ml-1 text-[10px] font-normal text-amber-200">est.*</span>}
                </td>
                <td className="px-4 py-3">
                  {formatPct(score.winRate)}
                  {isXrplRow(wallet) && <span className="ml-1 text-[10px] text-amber-200">est.*</span>}
                </td>
                <td className="px-4 py-3 text-muted">{txLabel}</td>
                <td className="px-4 py-3 text-muted">
                  {wallet.chainsActive.map((c) => chainLabels[c]).join(", ")}
                </td>
                <td className="px-4 py-3">
                  <Link
                    href={`/copy/${wallet.address}`}
                    prefetch={false}
                    className="rounded-lg border border-accent/40 px-3 py-1 text-xs text-accent hover:bg-accent/10"
                  >
                    Copy
                  </Link>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
    </div>
  );
}
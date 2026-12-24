import { formatAddress } from "@/lib/scoring";
import type { WalletTransferHistory as History } from "@/lib/indexer/wallet-transfer-history";

function formatAmount(value: string, decimals: number): string {
  try {
    const raw = value.startsWith("0x") ? BigInt(value) : BigInt(value || "0");
    const base = BigInt(10) ** BigInt(Math.max(0, Math.min(decimals, 36)));
    const whole = raw / base;
    const frac = raw % base;
    if (frac === BigInt(0)) return whole.toLocaleString();
    const fracStr = frac.toString().padStart(Number(decimals), "0").replace(/0+$/, "").slice(0, 4);
    return `${whole.toLocaleString()}.${fracStr}`;
  } catch {
    return "—";
  }
}

export function WalletTransferHistory({ history }: { history: History | null }) {
  if (!history) return null;

  return (
    <section className="rounded-xl border border-border bg-surface p-4" data-testid="wallet-transfer-history">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-medium">Recent transfer history</h2>
        <p className="text-xs text-muted">
          {history.source === "alchemy"
            ? "Indexed address history"
            : history.source === "rpc-logs"
              ? "Recent on-chain logs"
              : "History unavailable"}
        </p>
      </div>
      <p className="mt-1 text-xs text-muted">
        Native, token, and internal transfers, newest first.
      </p>
      {history.transfers.length === 0 ? (
        <p className="mt-3 text-sm text-muted">
          {history.error
            ? "Transfer history could not be loaded for this wallet right now."
            : "No recent native or ERC-20 transfers found for this wallet."}
        </p>
      ) : (
        <div className="mt-4 space-y-2">
          {history.transfers.map((tx) => (
            <div
              key={`${tx.chain}-${tx.hash}-${tx.contractAddress}-${tx.from}-${tx.to}-${tx.category}`}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/70 px-4 py-3 text-sm"
            >
              <div className="flex items-center gap-3">
                <span
                  className={`rounded-md px-2 py-0.5 text-xs font-semibold ${
                    tx.direction === "IN"
                      ? "bg-emerald-500/15 text-emerald-300"
                      : "bg-amber-500/15 text-amber-300"
                  }`}
                >
                  {tx.direction}
                </span>
                <div>
                  <p className="font-medium">
                    {formatAmount(tx.value, tx.tokenDecimal)} {tx.tokenSymbol}
                  </p>
                  <p className="text-xs text-muted">
                    {tx.chain} · {formatAddress(tx.direction === "IN" ? tx.from : tx.to)}
                  </p>
                </div>
              </div>
              <div className="text-right text-xs text-muted">
                {tx.timeStamp ? new Date(tx.timeStamp * 1000).toLocaleString() : `Block ${tx.blockNumber || "—"}`}
                {tx.explorerUrl && (
                  <div>
                    <a
                      href={tx.explorerUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-6 min-w-6 items-center justify-end text-accent hover:underline"
                    >
                      View tx ↗
                    </a>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

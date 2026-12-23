import type { BinanceHoldingsResult } from "@/lib/indexer/binance-wallet-holdings";

const chainName: Record<string, string> = { bsc: "BSC", ethereum: "Ethereum", base: "Base", solana: "Solana" };

function usd(v: number | null) {
  if (v === null) return "—";
  if (v >= 1000) return `$${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toPrecision(3)}`;
}

export function BinanceHoldingsCard({ data }: { data: BinanceHoldingsResult | null }) {
  if (!data || data.holdings.length === 0) return null;
  return (
    <div className="rounded-xl border border-border bg-surface p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm font-medium">
          Current holdings on {chainName[data.chain] ?? data.chain} (Binance Web3 wallet tracker)
        </p>
        <p className="text-xs text-muted">Total ≈ {usd(data.totalValueUsd)}</p>
      </div>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="text-muted">
            <tr>
              <th className="py-1 pr-3 font-medium">Token</th>
              <th className="py-1 pr-3 font-medium">Quantity</th>
              <th className="py-1 pr-3 font-medium">Value</th>
              <th className="py-1 pr-3 font-medium">24h</th>
              <th className="py-1 font-medium">Risk</th>
            </tr>
          </thead>
          <tbody>
            {data.holdings.map((h) => (
              <tr key={`${h.contractAddress}-${h.symbol}`} className="border-t border-border">
                <td className="py-1 pr-3">{h.symbol}</td>
                <td className="py-1 pr-3">{h.quantity.toLocaleString("en-US", { maximumFractionDigits: 4 })}</td>
                <td className="py-1 pr-3">{usd(h.valueUsd)}</td>
                <td className="py-1 pr-3">{h.change24hPct === null ? "—" : `${h.change24hPct.toFixed(2)}%`}</td>
                <td className="py-1">{h.riskLevel ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-muted">
        Read-only snapshot of tracked token positions. Not financial advice.
      </p>
    </div>
  );
}

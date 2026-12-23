import type { PortfolioResult } from "@/lib/indexer/alchemy-portfolio";

function usd(v: number | null) {
  if (v === null) return "—";
  if (v >= 1000) return `$${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toPrecision(3)}`;
}

export function AlchemyHoldingsCard({ data }: { data: PortfolioResult | null }) {
  if (!data) return null;
  return (
    <section className="rounded-xl border border-border bg-surface p-4" data-testid="alchemy-holdings">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm font-medium">Holdings and value</p>
        <p className="text-xs text-muted">Total ≈ {usd(data.totalValueUsd)}</p>
      </div>
      {data.holdings.length === 0 ? (
        <p className="mt-3 text-sm text-muted">No token balances returned for this wallet.</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-muted">
              <tr>
                <th className="py-1 pr-3 font-medium">Token</th>
                <th className="py-1 pr-3 font-medium">Chain</th>
                <th className="py-1 pr-3 font-medium">Quantity</th>
                <th className="py-1 font-medium">Value</th>
              </tr>
            </thead>
            <tbody>
              {data.holdings.map((h) => (
                <tr key={`${h.chain}-${h.tokenAddress ?? "native"}-${h.symbol}`} className="border-t border-border">
                  <td className="py-1 pr-3">{h.symbol}</td>
                  <td className="py-1 pr-3">{h.chain}</td>
                  <td className="py-1 pr-3">{h.quantity.toLocaleString("en-US", { maximumFractionDigits: 4 })}</td>
                  <td className="py-1">{usd(h.valueUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

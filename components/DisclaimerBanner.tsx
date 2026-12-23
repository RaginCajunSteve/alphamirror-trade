import Link from "next/link";

export function DisclaimerBanner({ compact = false }: { compact?: boolean }) {
  if (compact) {
    return (
      <p className="text-xs text-muted">
        Not financial advice. Rankings are historical on-chain estimates; past performance does not
        guarantee future results. On-chain transactions are irreversible and copy trading carries a
        risk of total loss.{" "}
        <Link href="/risk" className="text-accent underline">
          Risk Disclosure
        </Link>
      </p>
    );
  }

  return (
    <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100/90">
      <strong className="font-medium">Risk disclosure:</strong> This is not financial advice.
      Rankings reflect historical on-chain activity. Copying trades or automated mirroring can result
      in total loss of funds. You keep custody of your wallet; review every transaction you sign and
      only approve allowances you understand.{" "}
      <Link href="/risk" className="underline">
        Read the full Risk Disclosure
      </Link>
      .
    </div>
  );
}

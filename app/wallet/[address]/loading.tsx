export default function WalletLoading() {
  return (
    <div className="space-y-8 animate-pulse">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-2">
          <div className="h-4 w-24 rounded bg-surface-2" />
          <div className="h-8 w-52 rounded bg-surface-2" />
          <div className="h-4 w-40 rounded bg-surface-2" />
        </div>
        <div className="h-11 w-40 rounded-xl bg-surface-2" />
      </div>

      <div className="h-9 w-72 rounded-lg border border-border bg-surface" />

      <div className="h-64 rounded-2xl border border-border bg-surface" />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="rounded-xl border border-border bg-surface p-4 space-y-2">
            <div className="h-3 w-24 rounded bg-surface-2" />
            <div className="h-7 w-20 rounded bg-surface-2" />
            <div className="h-3 w-32 rounded bg-surface-2" />
          </div>
        ))}
      </div>

      <div className="h-48 rounded-2xl border border-border bg-surface" />
      <div className="h-56 rounded-2xl border border-border bg-surface" />
    </div>
  );
}

export default function LeaderboardLoading() {
  return (
    <div className="space-y-6 animate-pulse">
      <div className="space-y-2">
        <div className="h-9 w-64 rounded bg-surface-2" />
        <div className="h-4 w-full max-w-xl rounded bg-surface-2" />
        <div className="h-4 w-full max-w-lg rounded bg-surface-2" />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-2">
          <div className="h-9 w-16 rounded-lg bg-surface-2" />
          <div className="h-9 w-16 rounded-lg bg-surface-2" />
          <div className="h-9 w-16 rounded-lg bg-surface-2" />
        </div>
        <div className="flex gap-2">
          <div className="h-8 w-20 rounded-lg bg-surface-2" />
          <div className="h-8 w-16 rounded-lg bg-surface-2" />
          <div className="h-8 w-16 rounded-lg bg-surface-2" />
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-border bg-surface">
        <div className="h-11 border-b border-border bg-surface-2" />
        <div className="divide-y divide-border/50">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="flex items-center justify-between gap-4 px-4 py-3.5">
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
    </div>
  );
}

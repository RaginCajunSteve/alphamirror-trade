export default function CopyLoading() {
  return (
    <div className="space-y-8 animate-pulse">
      <div className="space-y-3">
        <div className="h-4 w-28 rounded bg-surface-2" />
        <div className="h-9 w-48 rounded bg-surface-2" />
        <div className="h-4 w-44 rounded bg-surface-2" />
      </div>

      <div className="h-44 rounded-2xl border border-border bg-surface" />
      <div className="h-36 rounded-2xl border border-border bg-surface" />
      <div className="h-64 rounded-2xl border border-border bg-surface" />
    </div>
  );
}

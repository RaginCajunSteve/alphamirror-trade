"use client";

import { useState } from "react";

export default function AlchemyUsagePage() {
  const [secret, setSecret] = useState("");
  const [result, setResult] = useState<string>("");
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setError(null);
    setResult("");
    const res = await fetch("/api/ops/alchemy-usage", {
      headers: { "x-ops-secret": secret },
    });
    const json = await res.json();
    if (!res.ok) {
      setError(json.error || `HTTP ${res.status}`);
      return;
    }
    setResult(JSON.stringify(json, null, 2));
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold">Alchemy compute usage</h1>
        <p className="mt-2 text-sm text-muted">
          Protected ops view. The admin access key stays on the server.
        </p>
      </div>
      <div className="flex flex-wrap gap-3">
        <input
          type="password"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          placeholder="Ops admin secret"
          className="min-w-64 flex-1 rounded-lg border border-border bg-surface px-3 py-2 text-sm"
        />
        <button
          type="button"
          onClick={load}
          className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-foreground"
        >
          Load usage
        </button>
      </div>
      {error && <p className="text-sm text-amber-300">{error}</p>}
      {result && (
        <pre className="overflow-x-auto rounded-xl border border-border bg-surface p-4 text-xs">{result}</pre>
      )}
    </div>
  );
}

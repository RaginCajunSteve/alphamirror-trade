/**
 * Transaction-hash dedupe shared by the Alchemy webhook route, the keeper watcher,
 * and keeper execution so a webhook delivery and the 2-minute poll never queue or
 * execute the same alpha trade twice.
 */

const HASH_RE = /^0x[0-9a-f]{64}$/;

export function normalizeHash(value) {
  if (typeof value !== "string") return null;
  const hash = value.trim().toLowerCase();
  return HASH_RE.test(hash) ? hash : null;
}

/** All alpha tx hashes referenced by a queue entry or execution record. */
export function entryHashes(row) {
  if (!row || typeof row !== "object") return [];
  const out = new Set();
  for (const value of [row.alphaTxHash, row.txHash, ...(Array.isArray(row.txHashes) ? row.txHashes : [])]) {
    const hash = normalizeHash(value);
    if (hash) out.add(hash);
  }
  return [...out];
}

export function tradeKey(chain, alphaWallet, hash) {
  return `${String(chain ?? "").toLowerCase()}:${String(alphaWallet ?? "").toLowerCase()}:${hash}`;
}

/** chain:alpha:hash keys already present in the queue or in recorded executions. */
export function knownTradeKeys(queue = [], executions = []) {
  const keys = new Set();
  for (const row of [...(queue ?? []), ...(executions ?? [])]) {
    if (!row || typeof row !== "object") continue;
    for (const hash of entryHashes(row)) keys.add(tradeKey(row.chain, row.alphaWallet, hash));
  }
  return keys;
}

/**
 * Watcher-side dedupe: drop hashes already queued (e.g. by a webhook) from a new
 * watcher entry. Returns null when every hash on the entry was already known.
 */
export function pruneWatcherEntry(entry, known) {
  const hashes = entryHashes(entry);
  if (!hashes.length) return entry;
  const fresh = hashes.filter((hash) => !known.has(tradeKey(entry.chain, entry.alphaWallet, hash)));
  if (!fresh.length) return null;
  for (const hash of fresh) known.add(tradeKey(entry.chain, entry.alphaWallet, hash));
  if (fresh.length === hashes.length) return entry;
  return { ...entry, txHashes: fresh, alphaTxHash: fresh[0] };
}

const EVM_RE = /^0x[0-9a-f]{40}$/;

/**
 * Build mirror-queue entries from Alchemy Address Activity items.
 * Only outgoing activity (fromAddress) of an active mirror's alpha wallet on the
 * webhook's chain is queued, one entry per (alpha, tx hash).
 */
export function buildWebhookQueueEntries({ activity, chain, mirrors, queue, executions, now = new Date() }) {
  if (!chain || !Array.isArray(activity)) return [];
  const active = (mirrors ?? []).filter(
    (m) => m && m.status === "active" && typeof m.alphaWallet === "string" && EVM_RE.test(m.alphaWallet.toLowerCase()),
  );
  if (!active.length) return [];

  const known = knownTradeKeys(queue, executions);
  const grouped = new Map();
  for (const row of activity) {
    if (!row || typeof row !== "object") continue;
    const from = String(row.fromAddress ?? "").toLowerCase();
    const hash = normalizeHash(row.hash);
    if (!EVM_RE.test(from) || !hash) continue;
    const matches = active.filter(
      (m) => m.alphaWallet.toLowerCase() === from && (m.allowedChains ?? ["base"]).includes(chain),
    );
    if (!matches.length) continue;
    const key = tradeKey(chain, from, hash);
    if (known.has(key)) continue;
    const existing = grouped.get(key);
    const token = tokenFromActivity(row);
    if (existing) {
      if (!existing.tokenAddress && !existing.tokenSymbol && token) Object.assign(existing, token);
      continue;
    }
    const entry = {
      id: `mq-${now.getTime().toString(36)}-${hash.slice(2, 8)}`,
      alphaWallet: matches[0].alphaWallet,
      chain,
      newTransfers: 1,
      timestamp: now.toISOString(),
      status: "queued",
      alphaTxHash: hash,
      txHashes: [hash],
      watchSource: "alchemy-webhook",
      source: "alchemy-webhook",
      ...(token ?? {}),
    };
    grouped.set(key, entry);
    known.add(key);
  }
  return [...grouped.values()];
}

const NATIVE_CATEGORIES = new Set(["external", "internal"]);

function tokenFromActivity(row) {
  const category = String(row.category ?? "").toLowerCase();
  const contract = String(row.rawContract?.address ?? "").toLowerCase();
  if (category === "token" && EVM_RE.test(contract)) {
    return { tokenAddress: contract, ...(row.asset ? { tokenSymbol: String(row.asset) } : {}) };
  }
  if (NATIVE_CATEGORIES.has(category)) return { tokenSymbol: "NATIVE" };
  return null;
}

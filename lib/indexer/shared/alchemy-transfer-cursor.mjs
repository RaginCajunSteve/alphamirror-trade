/**
 * Incremental alchemy_getAssetTransfers cache.
 *
 * The leaderboard indexer re-paginates each wallet's recent ERC-20 history on every run.
 * This module keeps the raw rows already fetched per chain + wallet in KV together with the
 * highest block scanned, so later runs only ask Alchemy for blocks after that cursor
 * (minus a small reorg overlap), then merge and dedupe with the cached rows.
 *
 * Raw Alchemy rows are cached before timestamp filling, so cached rows missing
 * metadata.blockTimestamp are resolved later from the timestamp caches.
 */

import { alchemyPaginateAssetTransfers } from "./alchemy-transfers.mjs";
import { alchemyChainFromUrl } from "./rpc-endpoints.mjs";

export const TRANSFER_CURSOR_KV_PREFIX = "alchemy-xfer-cursor:v1:";
/** Entries for wallets that drop out of the candidate pool expire after 30 days. */
export const TRANSFER_CURSOR_KV_TTL_SEC = 30 * 24 * 3600;
/** KV values above this size are not written (KV limit is 25 MiB; stay far below). */
export const TRANSFER_CURSOR_MAX_BYTES = 4_000_000;
const VERSION = 1;

/** Small reorg overlap in blocks, roughly 5-15 minutes per chain. */
export const TRANSFER_REORG_OVERLAP_BLOCKS = {
  ethereum: 32,
  bsc: 64,
  polygon: 64,
  avalanche: 64,
  base: 150,
  optimism: 150,
  unichain: 150,
  arbitrum: 900,
  linea: 150,
  scroll: 150,
};

export function transferCursorKey(chainKey, address) {
  return `${TRANSFER_CURSOR_KV_PREFIX}${chainKey}:${String(address).toLowerCase()}`;
}

export function transferRowKey(row) {
  if (row?.uniqueId) return `uid:${row.uniqueId}`;
  return [
    row?.hash ?? "",
    String(row?.from ?? "").toLowerCase(),
    String(row?.to ?? "").toLowerCase(),
    String(row?.rawContract?.address ?? "").toLowerCase(),
    row?.category ?? "",
    row?.rawContract?.value ?? row?.value ?? "",
  ].join(":").toLowerCase();
}

function blockOf(row) {
  return Number.parseInt(row?.blockNum ?? "0", 16) || 0;
}

function toHex(n) {
  return `0x${Math.max(0, Math.floor(n)).toString(16)}`;
}

/** Newest first, matching Alchemy order "desc". */
export function sortTransfersDesc(rows) {
  return [...rows].sort((a, b) => blockOf(b) - blockOf(a));
}

/** Merge row lists, keeping the first occurrence of each transfer. */
export function dedupeTransferRows(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const row of list ?? []) {
      const key = transferRowKey(row);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(row);
    }
  }
  return out;
}

function validDirection(state) {
  return state && Number.isFinite(state.cursor) && state.cursor >= 0 && Array.isArray(state.rows);
}

async function readState(kv, key) {
  try {
    const state = await kv.get(key, "json");
    if (!state || state.v !== VERSION) return null;
    if (!validDirection(state.out) || !validDirection(state.in)) return null;
    return state;
  } catch {
    return null;
  }
}

async function writeState(kv, key, state) {
  try {
    const body = JSON.stringify(state);
    if (body.length > TRANSFER_CURSOR_MAX_BYTES) return false;
    await kv.put(key, body, { expirationTtl: TRANSFER_CURSOR_KV_TTL_SEC });
    return true;
  } catch {
    return false;
  }
}

/**
 * Scan forward from fromBlock (ascending) until the last page or maxScanPages.
 * Returns rows and the highest block fully covered.
 */
async function scanForward(baseUrl, params, fromBlock, options, maxScanPages, pageSize) {
  const rows = [];
  let pageKey = null;
  let pages = 0;
  for (let page = 0; page < maxScanPages; page++) {
    const result = await alchemyPaginateAssetTransfers(
      baseUrl,
      { ...params, fromBlock: toHex(fromBlock), toBlock: "latest", order: "asc", ...(pageKey ? { pageKey } : {}) },
      { ...options, limit: pageSize, pageSize, maxPages: 1, skipTimestampFill: true },
    );
    pages += result.pages;
    rows.push(...result.transfers);
    pageKey = result.pageKey;
    if (!pageKey) break;
  }
  const complete = !pageKey;
  const highest = rows.reduce((max, row) => Math.max(max, blockOf(row)), fromBlock);
  return { rows, pages, complete, highest };
}

async function refreshDirection({
  baseUrl, params, prev, limit, maxPages, pageSize, maxScanPages, overlap, head, options,
}) {
  const stats = { mode: "full", pages: 0, fetched: 0 };

  const fullFetch = async () => {
    const result = await alchemyPaginateAssetTransfers(
      baseUrl,
      { ...params, fromBlock: "0x0", toBlock: "latest", order: "desc" },
      { ...options, limit, maxPages, pageSize, skipTimestampFill: true },
    );
    stats.mode = "full";
    stats.pages += result.pages;
    stats.fetched += result.transfers.length;
    const cursor = Number.isFinite(head)
      ? head
      : result.transfers.reduce((max, row) => Math.max(max, blockOf(row)), 0);
    return {
      limit,
      cursor,
      floor: result.transfers.length >= limit
        ? result.transfers.reduce((min, row) => Math.min(min, blockOf(row)), Infinity)
        : 0,
      rows: sortTransfersDesc(dedupeTransferRows(result.transfers)).slice(0, limit),
    };
  };

  if (!prev) return { ...(await fullFetch()), stats };

  // A larger limit than the cached window cannot be served from the cache alone.
  if (limit > (prev.limit ?? 0) && (prev.rows.length >= (prev.limit ?? 0)) && (prev.floor ?? 0) > 0) {
    return { ...(await fullFetch()), stats };
  }

  const fromBlock = Math.max(0, prev.cursor - overlap + 1);
  const scan = await scanForward(baseUrl, params, fromBlock, options, maxScanPages, pageSize);
  stats.mode = "incremental";
  stats.pages += scan.pages;
  stats.fetched += scan.rows.length;

  if (!scan.complete && scan.highest - 1 <= prev.cursor) {
    // No forward progress (extremely dense range). Keep the old state untouched.
    stats.mode = "incremental-stalled";
    return { limit: prev.limit ?? limit, cursor: prev.cursor, floor: prev.floor ?? 0, rows: prev.rows, stats };
  }

  // Blocks at or after fromBlock were re-read (or, when incomplete, read up to scan.highest),
  // so cached rows in the covered range are replaced. This drops reorged-out transfers.
  // An incomplete ascending scan may stop in the middle of its highest block, so that
  // block is not treated as covered and the cursor stops just before it.
  const coveredTo = scan.complete ? Infinity : scan.highest - 1;
  const keptCached = prev.rows.filter((row) => {
    const b = blockOf(row);
    return b < fromBlock || b > coveredTo;
  });
  const keep = Math.max(limit, prev.limit ?? 0);
  const merged = sortTransfersDesc(dedupeTransferRows(scan.rows, keptCached));
  const rows = merged.slice(0, keep);
  const dropped = merged.length > rows.length;

  let cursor;
  if (scan.complete) cursor = Number.isFinite(head) ? Math.max(head, scan.highest) : scan.highest;
  else cursor = scan.highest - 1;
  cursor = Math.max(cursor, prev.cursor);

  let floor = prev.floor ?? 0;
  if (dropped) floor = Math.max(floor, rows.reduce((min, row) => Math.min(min, blockOf(row)), Infinity));

  return { limit: keep, cursor, floor: Number.isFinite(floor) ? floor : 0, rows, stats };
}

/**
 * Like fetching outbound + inbound ERC-20 transfers with alchemyPaginateAssetTransfers,
 * but incremental when a KV store is available.
 *
 * Returns { outbound, inbound, stats } where outbound/inbound are raw Alchemy rows (desc).
 */
export async function alchemyIncrementalTokenTransfers({
  baseUrl,
  chainKey,
  address,
  common,
  limit,
  maxPages,
  pageSize,
  kv,
  options = {},
  maxScanPages = 3,
  now = Date.now(),
}) {
  const chain = chainKey ?? alchemyChainFromUrl(baseUrl);
  const useKv = kv && typeof kv.get === "function" && typeof kv.put === "function" && chain;
  const key = useKv ? transferCursorKey(chain, address) : null;
  const prev = useKv ? await readState(kv, key) : null;
  const overlap = TRANSFER_REORG_OVERLAP_BLOCKS[chain] ?? 128;

  let head = null;
  if (typeof options.getHeadBlock === "function") {
    try { head = await options.getHeadBlock(); } catch { head = null; }
  }
  if (prev && !Number.isFinite(head)) head = null;

  const base = { baseUrl, chainKey: chain, limit, maxPages, pageSize, maxScanPages, overlap, head, options };
  // Both directions run concurrently, as the original Promise.all fetch did.
  const [out, inn] = await Promise.all([
    refreshDirection({
      ...base,
      params: { ...common, fromAddress: address },
      prev: prev ? { ...prev.out, limit: prev.limit } : null,
    }),
    refreshDirection({
      ...base,
      params: { ...common, toAddress: address },
      prev: prev ? { ...prev.in, limit: prev.limit } : null,
    }),
  ]);

  if (useKv) {
    const next = {
      v: VERSION,
      limit: Math.max(out.limit ?? limit, inn.limit ?? limit),
      updatedAt: now,
      out: { cursor: out.cursor, floor: out.floor, rows: out.rows },
      in: { cursor: inn.cursor, floor: inn.floor, rows: inn.rows },
    };
    await writeState(kv, key, next);
  }

  return {
    outbound: out.rows.slice(0, limit),
    inbound: inn.rows.slice(0, limit),
    stats: { out: out.stats, in: inn.stats, cached: Boolean(prev) },
  };
}

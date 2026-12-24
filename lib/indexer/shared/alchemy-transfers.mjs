/** Shared Alchemy Transfers API helpers. API keys stay in env and are never returned. */

import { alchemyChainFromUrl, alchemyRpcUrl, blockHeaderRpcUrls, isAlchemyRpcUrl } from "./rpc-endpoints.mjs";

/** EVM chains where alchemy_getAssetTransfers is enabled on the Alpha Mirror Alchemy app. */
export const ALCHEMY_TRANSFERS_CHAINS = [
  "ethereum",
  "base",
  "arbitrum",
  "optimism",
  "polygon",
  "bsc",
  "unichain",
  "linea",
  "avalanche",
  "scroll",
];

/** Chains Alpha Mirror supports that cannot use alchemy_getAssetTransfers. */
export const ALCHEMY_TRANSFERS_UNSUPPORTED_CHAINS = ["solana", "tron", "xrpl"];

/** Documented compute-unit cost of one alchemy_getAssetTransfers call. */
export const ALCHEMY_GET_ASSET_TRANSFERS_CU = 120;

/** Alchemy hard cap per page. */
export const ALCHEMY_TRANSFERS_MAX_COUNT = 1000;

/** pageKey TTL from Alchemy docs. */
export const ALCHEMY_TRANSFERS_PAGE_KEY_TTL_MS = 10 * 60_000;

export function alchemyTransfersSupported(chainKey) {
  return ALCHEMY_TRANSFERS_CHAINS.includes(chainKey);
}

export function alchemyTransfersBaseUrl(chainKey, env = {}) {
  if (!alchemyTransfersSupported(chainKey)) return null;
  return alchemyRpcUrl(chainKey, env);
}

export function toAlchemyMaxCount(limit) {
  const n = Math.min(Math.max(Number(limit) || 1, 1), ALCHEMY_TRANSFERS_MAX_COUNT);
  return `0x${n.toString(16)}`;
}

function redactAlchemyError(message) {
  return String(message ?? "alchemy_getAssetTransfers failed").replace(
    /https:\/\/[^\s]+alchemy\.com\/v2\/[^\s]+/gi,
    "https://*.g.alchemy.com/v2/[redacted]",
  );
}

/**
 * One alchemy_getAssetTransfers page.
 * Returns transfers plus pageKey so callers can paginate within the 10-minute TTL.
 */
export async function alchemyGetAssetTransfers(baseUrl, params, options = {}) {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const fetchImpl = options.fetchImpl ?? fetch;
  let res;
  for (let attempt = 0; ; attempt++) {
    res = await fetchImpl(baseUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "alchemy_getAssetTransfers",
        params: [params],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 429 || attempt >= 3) break;
    await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
  }
  if (res.status === 402 || res.status === 403 || res.status === 429) {
    throw new Error(`HTTP ${res.status}`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(redactAlchemyError(body.error.message));
  const pageKey = typeof body.result?.pageKey === "string" && body.result.pageKey
    ? body.result.pageKey
    : null;
  return {
    transfers: Array.isArray(body.result?.transfers) ? body.result.transfers : [],
    pageKey,
  };
}

/**
 * Follow pageKey until `limit` rows, `maxPages`, or the last page.
 * Each page is one 120 CU call. Keep maxPages small.
 */
export async function alchemyPaginateAssetTransfers(baseUrl, params, options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 1, 1), ALCHEMY_TRANSFERS_MAX_COUNT * 3);
  const maxPages = Math.min(Math.max(Number(options.maxPages) || 1, 1), 5);
  const pageSize = Math.min(limit, options.pageSize ?? limit, ALCHEMY_TRANSFERS_MAX_COUNT);
  const transfers = [];
  let pageKey = null;
  let pages = 0;

  for (let page = 0; page < maxPages && transfers.length < limit; page++) {
    const remaining = limit - transfers.length;
    const result = await alchemyGetAssetTransfers(
      baseUrl,
      {
        ...params,
        maxCount: toAlchemyMaxCount(Math.min(pageSize, remaining)),
        ...(pageKey ? { pageKey } : {}),
      },
      options,
    );
    pages += 1;
    transfers.push(...result.transfers);
    pageKey = result.pageKey;
    if (!pageKey) break;
  }

  const kept = transfers.slice(0, limit);
  if (!options.skipTimestampFill) await fillMissingBlockTimestamps(baseUrl, kept, options);
  return {
    transfers: kept,
    pageKey,
    pages,
  };
}

const blockTimestampCache = new Map();

/** Historical block timestamps never change, so the KV copy can live a long time. */
export const BLOCK_TIMESTAMP_KV_PREFIX = "block-ts:v1:";
export const BLOCK_TIMESTAMP_KV_TTL_SEC = 180 * 24 * 3600;
const BLOCK_TIMESTAMP_BATCH = 25;

export function clearBlockTimestampMemoryCache() {
  blockTimestampCache.clear();
}

function timestampKv(options) {
  const kv = options.kv ?? options.env?.DATA_KV ?? options.env?.alchemyCacheKv ?? null;
  return kv && typeof kv.get === "function" && typeof kv.put === "function" ? kv : null;
}

function normalizeBlockHex(blockNum) {
  if (typeof blockNum !== "string") return null;
  const n = Number.parseInt(blockNum, 16);
  return Number.isFinite(n) && n >= 0 ? `0x${n.toString(16)}` : null;
}

function applyCachedTimestamps(rows, lookup) {
  for (const row of rows) {
    if (row?.metadata?.blockTimestamp || !row?.blockNum) continue;
    const iso = lookup(row.blockNum);
    if (iso) row.metadata = { ...(row.metadata ?? {}), blockTimestamp: iso };
  }
}

async function fetchBlockTimestamps(url, chunk, fetchImpl, timeoutMs) {
  const batch = chunk.map((blockNum, id) => ({
    jsonrpc: "2.0",
    id,
    method: "eth_getBlockByNumber",
    params: [blockNum, false],
  }));
  let res;
  for (let attempt = 0; ; attempt++) {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 429 || attempt >= (isAlchemyRpcUrl(url) ? 3 : 1)) break;
    await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
  }
  if (!res.ok) return new Map();
  const body = await res.json().catch(() => null);
  const items = Array.isArray(body) ? body : body && typeof body === "object" ? [body] : [];
  const found = new Map();
  items.forEach((item, index) => {
    const id = Number.isInteger(item?.id) ? item.id : items.length === chunk.length ? index : null;
    const blockNum = id === null ? null : chunk[id];
    const hex = item?.result?.timestamp;
    if (!blockNum || typeof hex !== "string") return;
    const seconds = Number.parseInt(hex, 16);
    if (!Number.isFinite(seconds) || seconds <= 0) return;
    found.set(blockNum, new Date(seconds * 1000).toISOString());
  });
  return found;
}

/**
 * Some Alchemy networks return metadata: null even when withMetadata is true.
 * Resolve those timestamps from, in order: in-memory cache, KV cache (when available),
 * free public RPC block headers, and only then the Alchemy URL as a last resort.
 *
 * options.chainKey   chain for the rows (inferred from an Alchemy baseUrl when omitted)
 * options.env        env with optional DATA_KV / RPC_URL_<CHAIN>
 * options.kv         KV binding (overrides env.DATA_KV)
 */
export async function fillMissingBlockTimestamps(baseUrl, rows, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const chainKey = options.chainKey ?? alchemyChainFromUrl(baseUrl);
  const scope = chainKey ?? (() => { try { return new URL(baseUrl).host; } catch { return baseUrl; } })();
  const memKey = (blockNum) => `${scope}:${normalizeBlockHex(blockNum) ?? blockNum}`;

  applyCachedTimestamps(rows, (blockNum) => blockTimestampCache.get(memKey(blockNum)));

  const missingBlocks = () => {
    const out = [];
    for (const row of rows) {
      if (row?.metadata?.blockTimestamp || !row?.blockNum) continue;
      if (!out.includes(row.blockNum)) out.push(row.blockNum);
    }
    return out;
  };

  let missing = missingBlocks();
  if (!missing.length) return rows;

  const kv = timestampKv(options);
  const kvKey = (blockNum) => `${BLOCK_TIMESTAMP_KV_PREFIX}${scope}:${normalizeBlockHex(blockNum) ?? blockNum}`;
  if (kv && chainKey) {
    await Promise.all(missing.map(async (blockNum) => {
      try {
        const iso = await kv.get(kvKey(blockNum));
        if (typeof iso === "string" && iso && Number.isFinite(Date.parse(iso))) {
          blockTimestampCache.set(memKey(blockNum), iso);
        }
      } catch {}
    }));
    applyCachedTimestamps(rows, (blockNum) => blockTimestampCache.get(memKey(blockNum)));
    missing = missingBlocks();
    if (!missing.length) return rows;
  }

  const urls = chainKey
    ? blockHeaderRpcUrls(chainKey, options.env ?? {}, baseUrl)
    : [baseUrl];
  if (!chainKey && baseUrl && !urls.includes(baseUrl)) urls.push(baseUrl);

  const resolved = new Map();
  for (let i = 0; i < missing.length; i += BLOCK_TIMESTAMP_BATCH) {
    let chunk = missing.slice(i, i + BLOCK_TIMESTAMP_BATCH);
    for (const url of urls) {
      if (!chunk.length) break;
      let found;
      try {
        found = await fetchBlockTimestamps(url, chunk, fetchImpl, timeoutMs);
      } catch {
        continue;
      }
      for (const [blockNum, iso] of found) {
        blockTimestampCache.set(memKey(blockNum), iso);
        resolved.set(blockNum, iso);
      }
      chunk = chunk.filter((blockNum) => !found.has(blockNum));
    }
  }
  applyCachedTimestamps(rows, (blockNum) => blockTimestampCache.get(memKey(blockNum)));

  if (kv && chainKey && resolved.size) {
    await Promise.all([...resolved].map(async ([blockNum, iso]) => {
      try {
        await kv.put(kvKey(blockNum), iso, { expirationTtl: BLOCK_TIMESTAMP_KV_TTL_SEC });
      } catch {}
    }));
  }
  return rows;
}

export function mapAlchemyTransfer(row, chainKey) {
  const decimalsRaw = row.rawContract?.decimal;
  const decimals = typeof decimalsRaw === "string" && decimalsRaw.startsWith("0x")
    ? Number.parseInt(decimalsRaw, 16)
    : Number(decimalsRaw ?? 18);
  return {
    hash: row.hash,
    from: row.from,
    to: row.to,
    value: row.rawContract?.value ?? "0",
    tokenSymbol: row.asset ?? (row.category === "external" ? nativeSymbol(chainKey) : "ERC20"),
    tokenDecimal: Number.isFinite(decimals) ? decimals : 18,
    contractAddress: row.rawContract?.address ?? "",
    timeStamp: row.metadata?.blockTimestamp
      ? Math.floor(new Date(row.metadata.blockTimestamp).getTime() / 1000)
      : 0,
    blockNumber: Number.parseInt(row.blockNum ?? "0", 16) || 0,
    chain: chainKey,
    category: row.category ?? "erc20",
    uniqueId: row.uniqueId ?? `${row.hash}:${row.category ?? "erc20"}`,
  };
}

function nativeSymbol(chainKey) {
  if (chainKey === "bsc") return "BNB";
  if (chainKey === "polygon") return "POL";
  if (chainKey === "avalanche") return "AVAX";
  return "ETH";
}

export function mergeAlchemyTransfers(rows, chainKey, limit) {
  const seen = new Set();
  const mapped = [];
  const sorted = [...rows].sort((a, b) => {
    const ta = a.metadata?.blockTimestamp ? new Date(a.metadata.blockTimestamp).getTime() : 0;
    const tb = b.metadata?.blockTimestamp ? new Date(b.metadata.blockTimestamp).getTime() : 0;
    if (tb !== ta) return tb - ta;
    const ba = Number.parseInt(a.blockNum ?? "0", 16) || 0;
    const bb = Number.parseInt(b.blockNum ?? "0", 16) || 0;
    return bb - ba;
  });
  for (const row of sorted) {
    const key = row.uniqueId
      ?? `${row.hash}:${row.from}:${row.to}:${row.rawContract?.address ?? ""}:${row.category ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    mapped.push(mapAlchemyTransfer(row, chainKey));
    if (mapped.length >= limit) break;
  }
  return mapped;
}

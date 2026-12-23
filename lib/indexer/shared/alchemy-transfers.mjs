/** Shared Alchemy Transfers API helpers. API keys stay in env and are never returned. */

import { alchemyRpcUrl } from "./rpc-endpoints.mjs";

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
  await fillMissingBlockTimestamps(baseUrl, kept, options);
  return {
    transfers: kept,
    pageKey,
    pages,
  };
}

const blockTimestampCache = new Map();

/** Some Alchemy networks return metadata: null even when withMetadata is true. */
export async function fillMissingBlockTimestamps(baseUrl, rows, options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;
  let host = baseUrl;
  try { host = new URL(baseUrl).host; } catch {}
  const missing = [];
  for (const row of rows) {
    if (row?.metadata?.blockTimestamp || !row?.blockNum) continue;
    const key = `${host}:${row.blockNum}`;
    if (blockTimestampCache.has(key)) {
      row.metadata = { ...(row.metadata ?? {}), blockTimestamp: blockTimestampCache.get(key) };
    } else if (!missing.includes(row.blockNum)) {
      missing.push(row.blockNum);
    }
  }
  for (let i = 0; i < missing.length; i += 50) {
    const chunk = missing.slice(i, i + 50);
    const batch = chunk.map((blockNum, id) => ({
      jsonrpc: "2.0",
      id,
      method: "eth_getBlockByNumber",
      params: [blockNum, false],
    }));
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await fetchImpl(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status !== 429 || attempt >= 3) break;
      await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** attempt));
    }
    if (!res.ok) continue;
    const body = await res.json().catch(() => null);
    if (!Array.isArray(body)) continue;
    for (const item of body) {
      const blockNum = chunk[item?.id];
      const hex = item?.result?.timestamp;
      if (!blockNum || !hex) continue;
      const iso = new Date(Number.parseInt(hex, 16) * 1000).toISOString();
      blockTimestampCache.set(`${host}:${blockNum}`, iso);
    }
    for (const row of rows) {
      if (row?.metadata?.blockTimestamp || !row?.blockNum) continue;
      const iso = blockTimestampCache.get(`${host}:${row.blockNum}`);
      if (iso) row.metadata = { ...(row.metadata ?? {}), blockTimestamp: iso };
    }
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

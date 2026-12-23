import type { Chain } from "@/lib/types";
import { rpcUrlsFor, type RpcEnv } from "./rpc-client";
import { alchemyRpcUrl, noteAlchemyHttpStatus } from "./shared/rpc-endpoints.mjs";

/**
 * Empirically verified free public RPCs that support wildcard eth_getLogs (without address)
 * and 3-call JSON-RPC batches. PublicNode/Allnodes rejects wildcard eth_getLogs without an
 * address field, so it is excluded from log-capable lists and kept only for basic RPC calls.
 */
const LOG_CAPABLE_RPCS: Partial<Record<Chain, string[]>> = {
  ethereum: ["https://eth.drpc.org", "https://1rpc.io/eth"],
  base: ["https://base.drpc.org", "https://1rpc.io/base"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum.drpc.org", "https://1rpc.io/arb"],
  optimism: ["https://mainnet.optimism.io", "https://optimism.drpc.org"],
  bsc: ["https://1rpc.io/bnb", "https://bsc.drpc.org"],
  avalanche: ["https://api.avax.network/ext/bc/C/rpc", "https://1rpc.io/avax/c", "https://avalanche.drpc.org"],
  polygon: ["https://polygon.drpc.org", "https://1rpc.io/matic"],
  scroll: ["https://rpc.scroll.io", "https://1rpc.io/scroll"],
  linea: ["https://rpc.linea.build", "https://1rpc.io/linea"],
  unichain: ["https://mainnet.unichain.org"],
};

const BASIC_PUBLIC_RPCS: Partial<Record<Chain, string[]>> = {
  ethereum: ["https://eth.drpc.org", "https://ethereum-rpc.publicnode.com", "https://1rpc.io/eth"],
  base: ["https://base.drpc.org", "https://base-rpc.publicnode.com", "https://1rpc.io/base"],
  arbitrum: ["https://arb1.arbitrum.io/rpc", "https://arbitrum.drpc.org", "https://arbitrum-one-rpc.publicnode.com"],
  optimism: ["https://mainnet.optimism.io", "https://optimism.drpc.org", "https://optimism-rpc.publicnode.com"],
  bsc: ["https://1rpc.io/bnb", "https://bsc-rpc.publicnode.com", "https://bsc-dataseed.binance.org"],
  avalanche: ["https://api.avax.network/ext/bc/C/rpc", "https://1rpc.io/avax/c", "https://avalanche-c-chain-rpc.publicnode.com"],
  polygon: ["https://polygon.drpc.org", "https://1rpc.io/matic", "https://polygon-bor-rpc.publicnode.com"],
  scroll: ["https://rpc.scroll.io", "https://scroll-rpc.publicnode.com"],
  linea: ["https://rpc.linea.build", "https://linea-rpc.publicnode.com"],
  unichain: ["https://mainnet.unichain.org", "https://unichain-rpc.publicnode.com"],
};

// Pure primitive caches (no Promises/I/O objects) — 100% Cloudflare Workers safe
const blockNumberCache = new Map<string, { block: bigint; at: number }>();
const BLOCK_CACHE_TTL_MS = 30_000;
const rpcRoundRobin = new Map<string, number>();

function isAllnodesPublicNode(url: string): boolean {
  return /publicnode\.com/i.test(url);
}

export function fastRpcUrlsFor(chain: Chain, env: RpcEnv = {}, forLogs = false): string[] {
  const curated = (forLogs ? LOG_CAPABLE_RPCS[chain] : BASIC_PUBLIC_RPCS[chain]) ?? [];
  const baseUrls = rpcUrlsFor(chain, env);
  const seen = new Set<string>();
  const out: string[] = [];
  const alchemy = alchemyRpcUrl(chain, env);
  // Prefer any user-configured dedicated RPC (non-publicnode) first, then curated healthy RPCs
  const envCustom = baseUrls.filter((u) => u && !isAllnodesPublicNode(u) && !curated.includes(u));
  const ordered = alchemy
    ? [alchemy, ...(forLogs ? [...curated, ...envCustom] : [...curated, ...baseUrls])]
    : forLogs
      ? [...curated, ...envCustom]
      : [...curated, ...baseUrls];
  for (const url of ordered) {
    if (!url || seen.has(url)) continue;
    if (forLogs && isAllnodesPublicNode(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

function rotateUrls(chain: Chain, urls: string[]): string[] {
  if (urls.length <= 1) return urls;
  if (urls[0]?.includes(".g.alchemy.com/")) {
    const rest = urls.slice(1);
    if (rest.length <= 1) return urls;
    const idx = (rpcRoundRobin.get(chain) ?? 0) % rest.length;
    rpcRoundRobin.set(chain, idx + 1);
    return [urls[0], ...rest.slice(idx), ...rest.slice(0, idx)];
  }
  const idx = (rpcRoundRobin.get(chain) ?? 0) % urls.length;
  rpcRoundRobin.set(chain, idx + 1);
  return [...urls.slice(idx), ...urls.slice(0, idx)];
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise((r) => setTimeout(r, ms));
}

function parseRetryAfterMs(header: string | null, fallbackMs: number): number {
  if (!header) return fallbackMs;
  const secs = Number.parseFloat(header.trim());
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(800, Math.max(100, Math.round(secs * 1000)));
  }
  return fallbackMs;
}

async function singleJsonRpc<T>(
  chain: Chain,
  url: string,
  method: string,
  params: unknown[],
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try { controller.abort(new Error("rpc timeout")); } catch {}
  }, timeoutMs);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: controller.signal,
    });
    if (!res.ok) {
      noteAlchemyHttpStatus(chain, url, res.status);
      const retryAfter = res.headers.get("retry-after");
      try { await res.body?.cancel(); } catch {}
      const err = new Error(`HTTP ${res.status}`) as Error & { status?: number; retryAfter?: string | null };
      err.status = res.status;
      err.retryAfter = retryAfter;
      throw err;
    }
    const json = (await res.json()) as { result?: T; error?: { message?: string; code?: number } };
    if (json.error) {
      throw new Error(json.error.message || `RPC error ${json.error.code ?? ""}`);
    }
    if (json.result === undefined) {
      throw new Error("empty rpc result");
    }
    return json.result;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sequential fallback across up to 3 public RPCs (1 subrequest in the happy path)
 * to stay well inside Cloudflare Workers' 50-subrequest limit and avoid 429 bursts.
 */
export async function raceJsonRpc<T>(
  chain: Chain,
  method: string,
  params: unknown[],
  env: RpcEnv = {},
  timeoutMs = 3_000,
): Promise<T> {
  const forLogs = method === "eth_getLogs";
  const urls = rotateUrls(chain, fastRpcUrlsFor(chain, env, forLogs).slice(0, 3));
  if (urls.length === 0) throw new Error("no rpc url configured");

  let lastErr: unknown = new Error("rpc error");
  for (const url of urls) {
    try {
      return await singleJsonRpc<T>(chain, url, method, params, timeoutMs);
    } catch (err) {
      lastErr = err;
      const e = err as { status?: number; retryAfter?: string | null };
      if (e?.status === 429) {
        await sleepMs(parseRetryAfterMs(e.retryAfter ?? null, 250));
      }
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(/abort|timeout/i.test(msg) ? "rpc timeout" : msg);
}

/**
 * Sends a JSON-RPC 2.0 batch in ONE HTTP subrequest, rotating across healthy log-capable
 * RPCs and falling back to the next provider if ANY eth_getLogs item in the batch fails.
 */
export async function batchJsonRpc(
  chain: Chain,
  calls: Array<{ method: string; params: unknown[] }>,
  env: RpcEnv = {},
  timeoutMs = 4_000,
): Promise<Array<{ result?: unknown; error?: string }>> {
  const hasLogs = calls.some((c) => c.method === "eth_getLogs");
  const urls = rotateUrls(chain, fastRpcUrlsFor(chain, env, hasLogs).slice(0, 3));
  if (urls.length === 0) throw new Error("no rpc url configured");

  const payload = calls.map((c, idx) => ({
    jsonrpc: "2.0",
    id: idx + 1,
    method: c.method,
    params: c.params,
  }));

  let lastErr: unknown = new Error("rpc error");
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try { controller.abort(new Error("rpc timeout")); } catch {}
    }, timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok) {
        noteAlchemyHttpStatus(chain, url, res.status);
        const retryAfter = res.headers.get("retry-after");
        try { await res.body?.cancel(); } catch {}
        if (res.status === 429 && i + 1 < urls.length) {
          await sleepMs(parseRetryAfterMs(retryAfter, 250));
        }
        throw new Error(`HTTP ${res.status}`);
      }
      const arr = (await res.json()) as Array<{ id?: number; result?: unknown; error?: { message?: string } }>;
      if (!Array.isArray(arr)) throw new Error("non-array batch response");
      const byId = new Map<number, { result?: unknown; error?: string }>();
      for (const item of arr) {
        if (typeof item?.id === "number") {
          byId.set(item.id, {
            result: item.result,
            error: item.error?.message,
          });
        }
      }
      const results = calls.map((_, idx) => byId.get(idx + 1) ?? { error: "missing batch item" });

      // If any eth_getLogs call returned an error (e.g. Allnodes address restriction,
      // 429 rate-limit, or block range cap), fall back to the next provider.
      const logError = calls.findIndex((c, idx) => c.method === "eth_getLogs" && results[idx]?.error);
      if (logError !== -1) {
        const errMsg = results[logError]?.error || "getLogs failed";
        if (/limit|429|rate/i.test(errMsg) && i + 1 < urls.length) {
          await sleepMs(250);
        }
        throw new Error(errMsg);
      }

      const anyOk = results.some((r) => r.result !== undefined);
      if (!anyOk) {
        throw new Error(results[0]?.error || "batch failed");
      }
      return results;
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }

  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(/abort|timeout/i.test(msg) ? "rpc timeout" : msg);
}

export async function getCachedBlockNumber(
  chain: Chain,
  env: RpcEnv = {},
  timeoutMs = 2_500,
): Promise<bigint> {
  const hit = blockNumberCache.get(chain);
  const now = Date.now();
  if (hit && now - hit.at < BLOCK_CACHE_TTL_MS) {
    return hit.block;
  }
  const hex = await raceJsonRpc<string>(chain, "eth_blockNumber", [], env, timeoutMs);
  const block = BigInt(hex);
  blockNumberCache.set(chain, { block, at: now });
  return block;
}

export function padAddressTopic(address: string): string {
  const clean = address.toLowerCase().replace(/^0x/, "");
  return "0x" + clean.padStart(64, "0");
}

export function toHexBlock(n: bigint): string {
  return "0x" + n.toString(16);
}

export interface RawRpcLog {
  transactionHash?: string | null;
  logIndex?: string | number | null;
  address?: string;
  blockNumber?: string;
}

export async function fastGetLogs(
  chain: Chain,
  topics: Array<string | null>,
  fromBlock: bigint,
  toBlock: bigint,
  env: RpcEnv = {},
  timeoutMs = 3_500,
): Promise<{ logs: RawRpcLog[]; blocksScanned: number }> {
  const maxSpan = BigInt(200);
  const cappedStart = toBlock > maxSpan && toBlock - fromBlock > maxSpan ? toBlock - maxSpan : fromBlock;
  let start = cappedStart;
  let span = toBlock >= start ? toBlock - start : BigInt(0);

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const logs = await raceJsonRpc<RawRpcLog[]>(
        chain,
        "eth_getLogs",
        [{ fromBlock: toHexBlock(start), toBlock: toHexBlock(toBlock), topics }],
        env,
        timeoutMs,
      );
      return {
        logs: Array.isArray(logs) ? logs : [],
        blocksScanned: Number(toBlock - start),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (attempt < 1 && span > maxSpan && /range|limit|too many|exceed|timeout|1000|500|100|50|block/i.test(msg)) {
        span = maxSpan;
        start = toBlock > span ? toBlock - span : BigInt(0);
        continue;
      }
      throw err;
    }
  }
  return { logs: [], blocksScanned: 0 };
}

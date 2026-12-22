import type { Chain } from "@/lib/types";
import { rpcUrlsFor, type RpcEnv } from "./rpc-client";

/**
 * Reliable free public RPCs per chain. Every call uses a per-request AbortController
 * and cancels unread bodies so Cloudflare Workers never retain dangling I/O promises.
 */
const EXTRA_PUBLIC_RPCS: Partial<Record<Chain, string[]>> = {
  ethereum: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org", "https://cloudflare-eth.com"],
  base: ["https://base-rpc.publicnode.com", "https://mainnet.base.org", "https://base.drpc.org"],
  arbitrum: ["https://arbitrum-one-rpc.publicnode.com", "https://arb1.arbitrum.io/rpc", "https://arbitrum.drpc.org"],
  optimism: ["https://optimism-rpc.publicnode.com", "https://mainnet.optimism.io", "https://optimism.drpc.org"],
  bsc: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.binance.org", "https://bsc-dataseed1.defibit.io"],
  avalanche: ["https://avalanche-c-chain-rpc.publicnode.com", "https://api.avax.network/ext/bc/C/rpc"],
  polygon: ["https://polygon-bor-rpc.publicnode.com", "https://polygon-rpc.com"],
  blast: ["https://blast.api.pocket.network"],
  scroll: ["https://scroll-rpc.publicnode.com", "https://rpc.scroll.io"],
  linea: ["https://linea-rpc.publicnode.com", "https://rpc.linea.build"],
  unichain: ["https://mainnet.unichain.org", "https://unichain-rpc.publicnode.com"],
};

// Pure primitive cache (no Promises/I/O objects) — 100% Cloudflare Workers safe
const blockNumberCache = new Map<string, { block: bigint; at: number }>();
const BLOCK_CACHE_TTL_MS = 30_000;

export function fastRpcUrlsFor(chain: Chain, env: RpcEnv = {}): string[] {
  const extras = EXTRA_PUBLIC_RPCS[chain] ?? [];
  const baseUrls = rpcUrlsFor(chain, env);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const url of [...extras, ...baseUrls]) {
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

async function singleJsonRpc<T>(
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
      try { await res.body?.cancel(); } catch {}
      throw new Error(`HTTP ${res.status}`);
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
  const urls = fastRpcUrlsFor(chain, env).slice(0, 3);
  if (urls.length === 0) throw new Error("no rpc url configured");

  let lastErr: unknown = new Error("rpc error");
  for (const url of urls) {
    try {
      return await singleJsonRpc<T>(url, method, params, timeoutMs);
    } catch (err) {
      lastErr = err;
    }
  }
  const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(/abort|timeout/i.test(msg) ? "rpc timeout" : msg);
}

/**
 * Sends a JSON-RPC 2.0 batch in ONE HTTP subrequest, falling back to the next RPC URL on failure.
 */
export async function batchJsonRpc(
  chain: Chain,
  calls: Array<{ method: string; params: unknown[] }>,
  env: RpcEnv = {},
  timeoutMs = 3_500,
): Promise<Array<{ result?: unknown; error?: string }>> {
  const urls = fastRpcUrlsFor(chain, env).slice(0, 3);
  if (urls.length === 0) throw new Error("no rpc url configured");

  const payload = calls.map((c, idx) => ({
    jsonrpc: "2.0",
    id: idx + 1,
    method: c.method,
    params: c.params,
  }));

  let lastErr: unknown = new Error("rpc error");
  for (const url of urls) {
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
        try { await res.body?.cancel(); } catch {}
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
      // If every single call in the batch failed (e.g. provider doesn't support getLogs), try next RPC
      const anyOk = calls.some((_, idx) => byId.get(idx + 1)?.result !== undefined);
      if (!anyOk) {
        const firstErr = byId.get(1)?.error || "batch failed";
        throw new Error(firstErr);
      }
      return calls.map((_, idx) => byId.get(idx + 1) ?? { error: "missing batch item" });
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
  let span = toBlock >= fromBlock ? toBlock - fromBlock : BigInt(0);
  let start = fromBlock;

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
      if (attempt < 1 && span > BigInt(200) && /range|limit|too many|exceed|timeout|1000|500|block/i.test(msg)) {
        span = BigInt(200);
        start = toBlock > span ? toBlock - span : BigInt(0);
        continue;
      }
      throw err;
    }
  }
  return { logs: [], blocksScanned: 0 };
}

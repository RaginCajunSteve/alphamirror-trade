import type { Chain } from "@/lib/types";
import { rpcUrlsFor, type RpcEnv } from "./rpc-client";

/**
 * Extra fast, free, reliable public RPC fallbacks raced alongside configured URLs.
 * Every call uses a per-request AbortController and cancels unread bodies so
 * Cloudflare Workers never retain dangling I/O promises across requests.
 */
const EXTRA_PUBLIC_RPCS: Partial<Record<Chain, string[]>> = {
  ethereum: ["https://ethereum-rpc.publicnode.com", "https://eth.drpc.org", "https://cloudflare-eth.com"],
  base: ["https://base-rpc.publicnode.com", "https://base.drpc.org", "https://mainnet.base.org"],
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

export function fastRpcUrlsFor(chain: Chain, env: RpcEnv = {}): string[] {
  const base = rpcUrlsFor(chain, env);
  const extras = EXTRA_PUBLIC_RPCS[chain] ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const url of [...base, ...extras]) {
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
  signal: AbortSignal,
): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal,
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
}

/**
 * Race up to 3 public RPC URLs for a chain in parallel with strict AbortController cleanup.
 */
export async function raceJsonRpc<T>(
  chain: Chain,
  method: string,
  params: unknown[],
  env: RpcEnv = {},
  timeoutMs = 4_000,
): Promise<T> {
  const urls = fastRpcUrlsFor(chain, env).slice(0, 3);
  if (urls.length === 0) {
    throw new Error("no rpc url configured");
  }

  const controllers = urls.map(() => new AbortController());
  const timer = setTimeout(() => {
    for (const c of controllers) {
      try { c.abort(new Error("rpc timeout")); } catch {}
    }
  }, timeoutMs);

  try {
    const result = await Promise.any(
      urls.map((url, idx) =>
        singleJsonRpc<T>(url, method, params, controllers[idx].signal).then((val) => {
          // Immediately abort slower sibling requests so no dangling fetch stays open
          controllers.forEach((c, i) => {
            if (i !== idx) {
              try { c.abort(); } catch {}
            }
          });
          return val;
        }),
      ),
    );
    return result;
  } catch (err) {
    if (err instanceof AggregateError) {
      const msgs = err.errors.map((e) => (e instanceof Error ? e.message : String(e)));
      if (msgs.some((m) => /timeout|abort/i.test(m))) {
        throw new Error("rpc timeout");
      }
      throw new Error(msgs[0] || "rpc error");
    }
    throw err instanceof Error ? err : new Error("rpc error");
  } finally {
    clearTimeout(timer);
    for (const c of controllers) {
      try { c.abort(); } catch {}
    }
  }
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

/**
 * Fetches logs over [fromBlock, toBlock] with automatic range halving if public RPCs
 * reject the block span, staying well inside Cloudflare Workers subrequest & time budgets.
 */
export async function fastGetLogs(
  chain: Chain,
  topics: Array<string | null>,
  fromBlock: bigint,
  toBlock: bigint,
  env: RpcEnv = {},
  timeoutMs = 4_000,
): Promise<{ logs: RawRpcLog[]; blocksScanned: number }> {
  let span = toBlock >= fromBlock ? toBlock - fromBlock : BigInt(0);
  let start = fromBlock;

  for (let attempt = 0; attempt < 3; attempt++) {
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
      if (attempt < 2 && span > BigInt(200) && /range|limit|too many|exceed|timeout|1000|500|block/i.test(msg)) {
        span = span / BigInt(4);
        if (span < BigInt(100)) span = BigInt(100);
        start = toBlock > span ? toBlock - span : BigInt(0);
        continue;
      }
      throw err;
    }
  }
  return { logs: [], blocksScanned: 0 };
}

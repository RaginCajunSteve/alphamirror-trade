import type { KvBinding } from "@/lib/data-adapter";
import type { Chain } from "@/lib/types";
import { isSolanaAddress, isTronAddress, isXrplAddress, isStellarAddress } from "@/lib/validation";
import {
  alchemyPaginateAssetTransfers,
  alchemyTransfersBaseUrl,
  alchemyTransfersSupported,
  mergeAlchemyTransfers,
} from "./shared/alchemy-transfers.mjs";
import { getIndexerEnv } from "./rpc-client";
import { fastGetLogs, padAddressTopic, getCachedBlockNumber, type RawRpcLog } from "./fast-rpc";

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const FRESH_MS = 10 * 60_000;
const KV_TTL_SECONDS = 3600;
const MAX_CHAINS = 4;
const PER_CHAIN_LIMIT = 20;
const MAX_ROWS = 40;
const LOOKBACK_BLOCKS = BigInt(200);
const INTERNAL_TRANSFER_CHAINS = new Set(["ethereum", "polygon", "base", "avalanche", "bsc"]);

function historyCategories(chain: Chain, includeInternal: boolean): string[] {
  const categories = ["external", "erc20"];
  if (includeInternal && INTERNAL_TRANSFER_CHAINS.has(chain)) categories.push("internal");
  return categories;
}

export const EVM_TX_EXPLORERS: Partial<Record<Chain, string>> = {
  ethereum: "https://etherscan.io/tx/",
  base: "https://basescan.org/tx/",
  arbitrum: "https://arbiscan.io/tx/",
  optimism: "https://optimistic.etherscan.io/tx/",
  polygon: "https://polygonscan.com/tx/",
  bsc: "https://bscscan.com/tx/",
  unichain: "https://uniscan.xyz/tx/",
  linea: "https://lineascan.build/tx/",
  avalanche: "https://snowtrace.io/tx/",
  scroll: "https://scrollscan.com/tx/",
};

export type WalletTransferRow = {
  hash: string;
  from: string;
  to: string;
  value: string;
  tokenSymbol: string;
  tokenDecimal: number;
  contractAddress: string;
  timeStamp: number;
  blockNumber: number;
  chain: Chain;
  category: string;
  direction: "IN" | "OUT" | "SELF";
  explorerUrl: string | null;
};

export type WalletTransferHistory = {
  address: string;
  transfers: WalletTransferRow[];
  source: "alchemy" | "rpc-logs" | "unavailable";
  chains: Chain[];
  fetchedAt: string;
  error?: string;
};

const memory = new Map<string, { at: number; data: WalletTransferHistory }>();

function cacheKey(address: string, chains: Chain[]): string {
  return `wallet-transfers:v1:${address.toLowerCase()}:${[...chains].sort().join(",")}`;
}

function isEvmWallet(address: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(address)
    && !isSolanaAddress(address)
    && !isTronAddress(address)
    && !isStellarAddress(address)
    && !isXrplAddress(address);
}

function directionFor(address: string, from: string, to: string): WalletTransferRow["direction"] {
  const wallet = address.toLowerCase();
  const inbound = to?.toLowerCase() === wallet;
  const outbound = from?.toLowerCase() === wallet;
  if (inbound && outbound) return "SELF";
  if (inbound) return "IN";
  return "OUT";
}

function withDisplay(row: Omit<WalletTransferRow, "direction" | "explorerUrl">, address: string): WalletTransferRow {
  const explorer = EVM_TX_EXPLORERS[row.chain];
  return {
    ...row,
    direction: directionFor(address, row.from, row.to),
    explorerUrl: explorer && row.hash ? `${explorer}${row.hash}` : null,
  };
}

function decodeLogAddress(topic?: string | null): string {
  if (!topic) return "";
  return `0x${topic.slice(-40)}`;
}

async function fetchAlchemyChainHistory(
  chain: Chain,
  address: string,
  env: Record<string, string | undefined>,
): Promise<WalletTransferRow[] | null> {
  const baseUrl = alchemyTransfersBaseUrl(chain, env);
  if (!baseUrl) return null;

  const load = async (includeInternal: boolean) => {
    const common = {
      fromBlock: "0x0",
      toBlock: "latest",
      category: historyCategories(chain, includeInternal),
      order: "desc",
      withMetadata: true,
      excludeZeroValue: true,
    };
    const [outbound, inbound] = await Promise.all([
      alchemyPaginateAssetTransfers(baseUrl, { ...common, fromAddress: address }, {
        limit: PER_CHAIN_LIMIT,
        maxPages: 1,
        pageSize: PER_CHAIN_LIMIT,
        timeoutMs: 8_000,
        chainKey: chain,
        env,
      }),
      alchemyPaginateAssetTransfers(baseUrl, { ...common, toAddress: address }, {
        limit: PER_CHAIN_LIMIT,
        maxPages: 1,
        pageSize: PER_CHAIN_LIMIT,
        timeoutMs: 8_000,
        chainKey: chain,
        env,
      }),
    ]);
    return [...outbound.transfers, ...inbound.transfers];
  };

  let rows;
  try {
    rows = await load(true);
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (!/internal/i.test(message)) throw err;
    rows = await load(false);
  }
  return mergeAlchemyTransfers(
    rows,
    chain,
    PER_CHAIN_LIMIT,
  ).map((row) => withDisplay({ ...row, chain }, address));
}

async function fetchRpcChainHistory(
  chain: Chain,
  address: string,
  env: Record<string, string | undefined>,
): Promise<WalletTransferRow[]> {
  const latest = await getCachedBlockNumber(chain, env, 2_500);
  const fromBlock = latest > LOOKBACK_BLOCKS ? latest - LOOKBACK_BLOCKS : BigInt(0);
  const padded = padAddressTopic(address);
  const [outbound, inbound] = await Promise.all([
    fastGetLogs(chain, [TRANSFER_TOPIC, padded], fromBlock, latest, env, 4_000),
    fastGetLogs(chain, [TRANSFER_TOPIC, null, padded], fromBlock, latest, env, 4_000),
  ]);
  const logs = [...outbound.logs, ...inbound.logs] as Array<RawRpcLog & {
    topics?: string[];
    data?: string;
    transactionHash?: string;
  }>;
  const seen = new Set<string>();
  const rows: WalletTransferRow[] = [];
  for (const log of logs) {
    const hash = log.transactionHash ?? "";
    const key = `${hash}:${log.logIndex ?? 0}`;
    if (!hash || seen.has(key)) continue;
    seen.add(key);
    const from = decodeLogAddress(log.topics?.[1]);
    const to = decodeLogAddress(log.topics?.[2]);
    rows.push(withDisplay({
      hash,
      from,
      to,
      value: log.data ?? "0x0",
      tokenSymbol: "ERC20",
      tokenDecimal: 18,
      contractAddress: log.address ?? "",
      timeStamp: 0,
      blockNumber: log.blockNumber ? Number.parseInt(log.blockNumber, 16) || 0 : 0,
      chain,
      category: "erc20",
    }, address));
  }
  rows.sort((a, b) => b.blockNumber - a.blockNumber);
  return rows.slice(0, PER_CHAIN_LIMIT);
}

export async function getWalletTransferHistory(
  address: string,
  chains: Chain[],
  ctx: { kv?: KvBinding | null; now?: number } = {},
): Promise<WalletTransferHistory | null> {
  if (!isEvmWallet(address)) return null;

  const evmChains = chains
    .filter((chain) => alchemyTransfersSupported(chain))
    .slice(0, MAX_CHAINS);
  if (evmChains.length === 0) return null;

  const now = ctx.now ?? Date.now();
  const key = cacheKey(address, evmChains);
  const mem = memory.get(key);
  if (mem && now - mem.at < FRESH_MS) return mem.data;

  if (ctx.kv) {
    try {
      const stored = (await ctx.kv.get(key, "json")) as { at: number; data: WalletTransferHistory } | null;
      if (stored && Number.isFinite(stored.at) && now - stored.at < FRESH_MS && Array.isArray(stored.data?.transfers)) {
        memory.set(key, stored);
        return stored.data;
      }
    } catch {
      // Cache reads must not block history.
    }
  }

  const env = await getIndexerEnv();
  const collected: WalletTransferRow[] = [];
  let source: WalletTransferHistory["source"] = "unavailable";
  let error: string | undefined;

  // Fetch every chain concurrently (at most MAX_CHAINS), then merge in the original chain
  // order so source/error selection matches the previous sequential loop exactly.
  const perChain = await Promise.all(evmChains.map(async (chain) => {
    const result: { rows: WalletTransferRow[]; source: "alchemy" | "rpc-logs" | null; error?: string } = {
      rows: [],
      source: null,
    };
    try {
      const alchemyRows = await fetchAlchemyChainHistory(chain, address, env);
      if (alchemyRows) {
        result.rows = alchemyRows;
        result.source = "alchemy";
        return result;
      }
    } catch (err) {
      result.error = err instanceof Error ? err.message : "alchemy transfers failed";
    }
    try {
      result.rows = await fetchRpcChainHistory(chain, address, env);
      result.source = "rpc-logs";
    } catch (err) {
      result.error = err instanceof Error ? err.message : "rpc history failed";
    }
    return result;
  }));

  for (const result of perChain) {
    if (result.error !== undefined) error = result.error;
    collected.push(...result.rows);
    if (result.source === "alchemy") source = "alchemy";
    else if (result.source === "rpc-logs" && source !== "alchemy") source = "rpc-logs";
  }

  collected.sort((a, b) => (b.timeStamp || b.blockNumber) - (a.timeStamp || a.blockNumber));
  const data: WalletTransferHistory = {
    address: address.toLowerCase(),
    transfers: collected.slice(0, MAX_ROWS),
    source: collected.length ? source : (error ? "unavailable" : source),
    chains: evmChains,
    fetchedAt: new Date(now).toISOString(),
    error: collected.length ? undefined : error,
  };

  const entry = { at: now, data };
  memory.set(key, entry);
  if (ctx.kv) {
    try {
      await ctx.kv.put(key, JSON.stringify(entry), { expirationTtl: KV_TTL_SECONDS });
    } catch {
      // Cache writes must not block history.
    }
  }
  return data;
}

export function resetWalletTransferHistoryCache() {
  memory.clear();
}

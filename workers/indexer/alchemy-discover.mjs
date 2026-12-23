import { getAddress } from "viem";
import {
  alchemyAssetTransfers,
  alchemyBaseUrl,
  alchemyTransfersAvailable,
} from "./alchemy-tokentx.mjs";
import { DISCOVERY_LOOKBACK_SEC, DISCOVERY_ROUTERS } from "./routers.mjs";
import { verifiedDiscoveryRouters } from "./router-code.mjs";

function isValidWallet(addr) {
  return typeof addr === "string" && /^0x[0-9a-fA-F]{40}$/.test(addr);
}

function transferTimestamp(row) {
  const iso = row?.metadata?.blockTimestamp;
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

async function rpcCall(baseUrl, method, params) {
  const res = await fetch(baseUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`Alchemy HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(body.error.message ?? "Alchemy RPC error");
  return body.result;
}

async function recentFromBlock(baseUrl, env, chain) {
  try {
    env.indexerBudget?.noteCall();
    const latestHex = await rpcCall(baseUrl, "eth_blockNumber", []);
    const latest = Number.parseInt(latestHex, 16);
    const blocksPerSec = {
      ethereum: 1 / 12,
      base: 0.5,
      arbitrum: 4,
      optimism: 0.5,
      polygon: 0.5,
      bsc: 0.4,
      unichain: 1,
      linea: 0.5,
      avalanche: 0.5,
      scroll: 1 / 3,
    }[chain] ?? 0.5;
    const lookback = Math.max(1_000, Math.ceil(DISCOVERY_LOOKBACK_SEC * blocksPerSec));
    const from = Math.max(0, latest - lookback);
    return `0x${from.toString(16)}`;
  } catch (err) {
    if (env.indexerBudget?.noteError(err)) throw err;
    return "0x0";
  }
}

async function transactionSender(baseUrl, hash, env, cache) {
  if (!hash) return null;
  if (cache.has(hash)) return cache.get(hash);
  try {
    env.indexerBudget?.noteCall();
    const tx = await rpcCall(baseUrl, "eth_getTransactionByHash", [hash]);
    const from = tx?.from?.toLowerCase() ?? null;
    cache.set(hash, from);
    return from;
  } catch (err) {
    if (env.indexerBudget?.noteError(err)) throw err;
    cache.set(hash, null);
    return null;
  }
}

function rememberTrader(found, address, chain, ts) {
  if (!isValidWallet(address)) return;
  const key = address.toLowerCase();
  const prev = found.get(key) ?? {
    address: key,
    chains: new Set(),
    lastSeen: 0,
  };
  prev.chains.add(chain);
  prev.lastSeen = Math.max(prev.lastSeen, ts);
  found.set(key, prev);
}

/** Discover traders from recent ERC-20 activity around verified DEX routers. */
export async function discoverFromRoutersAlchemy(env, chain, perRouter = 60) {
  if (!alchemyTransfersAvailable(env, chain)) return [];

  const baseUrl = alchemyBaseUrl(chain, env);
  if (!baseUrl) return [];

  const routers = await verifiedDiscoveryRouters(chain, DISCOVERY_ROUTERS[chain] ?? [], env);
  const found = new Map();
  const target = perRouter * routers.length * 3;
  const maxCount = `0x${Math.min(perRouter * 2, 1000).toString(16)}`;
  const fromBlock = await recentFromBlock(baseUrl, env, chain);
  const cutoff = Math.floor(Date.now() / 1000) - DISCOVERY_LOOKBACK_SEC;
  const senderCache = new Map();

  console.log(
    `alchemy-discover ${chain}: ${routers.length} routers, fromBlock=${fromBlock}, target≤${target}`,
  );

  for (const router of routers) {
    if (found.size >= target) break;
    const routerAddr = getAddress(router);
    const routerLower = routerAddr.toLowerCase();
    for (const filter of [{ toAddress: routerAddr }, { fromAddress: routerAddr }]) {
      if (found.size >= target) break;
      env.indexerBudget?.noteCall();
      try {
        const rows = await alchemyAssetTransfers(baseUrl, {
          fromBlock,
          toBlock: "latest",
          category: ["erc20"],
          maxCount,
          order: "desc",
          withMetadata: true,
          ...filter,
        });

        for (const row of rows) {
          const ts = transferTimestamp(row);
          if (ts && ts < cutoff) continue;
          const counterparty = (filter.toAddress ? row.from : row.to)?.toLowerCase();
          const sender = await transactionSender(baseUrl, row.hash, env, senderCache);
          const trader = sender && sender !== routerLower ? sender : counterparty;
          if (!trader || trader === routerLower) continue;
          rememberTrader(found, trader, chain, ts);
          if (found.size >= target) break;
        }
      } catch (err) {
        if (env.indexerBudget?.noteError(err)) throw err;
        console.warn(`alchemy-discover ${chain} ${routerAddr.slice(0, 10)}: ${err.message}`);
      }
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  return [...found.values()]
    .sort((a, b) => b.lastSeen - a.lastSeen)
    .slice(0, perRouter * 6)
    .map((r) => ({
      address: r.address,
      chains: [...r.chains],
      lastSeen: r.lastSeen,
      source: "alchemy-router-discovery",
    }));
}

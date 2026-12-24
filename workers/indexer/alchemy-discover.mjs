import { getAddress } from "viem";
import {
  alchemyAssetTransfers,
  alchemyBaseUrl,
  alchemyTransfersAvailable,
} from "./alchemy-tokentx.mjs";
import { DISCOVERY_LOOKBACK_SEC, DISCOVERY_ROUTERS } from "./routers.mjs";
import { verifiedDiscoveryRouters } from "./router-code.mjs";
import { isBurnAddress } from "../../lib/indexer/shared/burn-addresses.mjs";

function isValidWallet(addr) {
  // Reject the zero address, burn addresses, and precompiles (mints/burns are not traders).
  return typeof addr === "string" && /^0x[0-9a-fA-F]{40}$/.test(addr) && !isBurnAddress(addr);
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

/** Chains whose router counterparties are mostly pools and other contracts. */
const ORIGINATOR_DISCOVERY_CHAINS = new Set(["unichain"]);

function isContractCode(code) {
  if (!code || code === "0x" || code === "0x0") return false;
  const hex = code.startsWith("0x") ? code.slice(2) : code;
  // EIP-7702 delegation designator: 0xef0100 followed by a 20-byte address.
  if (hex.length === 46 && hex.toLowerCase().startsWith("ef0100")) return false;
  return hex.length > 0;
}

async function rpcBatch(baseUrl, env, calls) {
  const out = new Array(calls.length).fill(null);
  for (let i = 0; i < calls.length; i += 50) {
    const chunk = calls.slice(i, i + 50);
    const batch = chunk.map((c, id) => ({ jsonrpc: "2.0", id, method: c.method, params: c.params }));
    let body;
    for (let attempt = 0; attempt < 4; attempt++) {
      env.indexerBudget?.noteCall();
      const res = await fetch(baseUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 429 && attempt < 3) {
        await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
        continue;
      }
      if (!res.ok) throw new Error(`Alchemy HTTP ${res.status}`);
      body = await res.json();
      break;
    }
    if (!Array.isArray(body)) throw new Error(body?.error?.message ?? "Alchemy batch error");
    for (const item of body) {
      if (item && typeof item.id === "number") out[i + item.id] = item.result ?? null;
    }
  }
  return out;
}

/** Map transfer rows to the account that sent each transaction, skipping contracts. */
async function transactionOriginators(baseUrl, env, rows) {
  const hashes = [...new Set(rows.map((r) => r.hash).filter(Boolean))];
  const txs = await rpcBatch(baseUrl, env, hashes.map((h) => ({ method: "eth_getTransactionByHash", params: [h] })));
  const originByHash = new Map();
  hashes.forEach((h, i) => {
    const from = txs[i]?.from?.toLowerCase();
    if (from) originByHash.set(h, from);
  });
  const origins = [...new Set(originByHash.values())];
  const codes = await rpcBatch(baseUrl, env, origins.map((a) => ({ method: "eth_getCode", params: [a, "latest"] })));
  const contracts = new Set();
  origins.forEach((a, i) => {
    if (isContractCode(codes[i])) contracts.add(a);
  });
  return { originByHash, contracts };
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
  prev.hits = (prev.hits ?? 0) + 1;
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
          category: ORIGINATOR_DISCOVERY_CHAINS.has(chain) ? ["erc20", "external"] : ["erc20"],
          maxCount,
          order: "desc",
          withMetadata: true,
          ...filter,
        }, { chainKey: chain, env });

        let origins = null;
        if (ORIGINATOR_DISCOVERY_CHAINS.has(chain)) {
          origins = await transactionOriginators(baseUrl, env, rows);
        }
        for (const row of rows) {
          const ts = transferTimestamp(row);
          if (ts && ts < cutoff) continue;
          const trader = origins
            ? origins.originByHash.get(row.hash)
            : (filter.toAddress ? row.from : row.to)?.toLowerCase();
          if (!trader || trader === routerLower) continue;
          if (origins?.contracts.has(trader)) continue;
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

  const originators = ORIGINATOR_DISCOVERY_CHAINS.has(chain);
  return [...found.values()]
    .sort((a, b) => (originators ? (b.hits ?? 0) - (a.hits ?? 0) : 0) || b.lastSeen - a.lastSeen)
    .slice(0, perRouter * 6)
    .map((r) => ({
      address: r.address,
      chains: [...r.chains],
      lastSeen: r.lastSeen,
      ...(r.hits ? { hits: r.hits } : {}),
      source: ORIGINATOR_DISCOVERY_CHAINS.has(chain) ? "alchemy-router-originator" : "alchemy-router-discovery",
    }));
}

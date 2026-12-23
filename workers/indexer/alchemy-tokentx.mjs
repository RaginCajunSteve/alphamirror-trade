import { rpcUrlsFor } from "./rpc-client.mjs";
import { markAlchemyChainDisabled } from "../../lib/indexer/shared/rpc-endpoints.mjs";
import {
  alchemyGetAssetTransfers,
  fillMissingBlockTimestamps,
  alchemyPaginateAssetTransfers,
  alchemyTransfersBaseUrl,
  mergeAlchemyTransfers,
} from "../../lib/indexer/shared/alchemy-transfers.mjs";
import { DISCOVERY_ROUTERS } from "./routers.mjs";

export function alchemyBaseUrl(chainKey, env) {
  const keyed = alchemyTransfersBaseUrl(chainKey, env);
  if (keyed) return keyed;

  for (const url of rpcUrlsFor(chainKey, env)) {
    const match = url.match(/https:\/\/([^.]+)\.g\.alchemy\.com\/v2\/([^/?]+)/);
    if (match) return url;
  }
  return null;
}

const readyCache = new Map();

export function alchemyTransfersAvailable(env, chainKey) {
  return Boolean(alchemyBaseUrl(chainKey, env));
}

/** True only when getAssetTransfers works (network enabled on the Alchemy app). */
export async function alchemyChainReady(env, chainKey) {
  const baseUrl = alchemyBaseUrl(chainKey, env);
  if (!baseUrl) return false;
  if (readyCache.has(chainKey)) return readyCache.get(chainKey);

  try {
    const probeRouter = (DISCOVERY_ROUTERS[chainKey] ?? [])[0]
      ?? "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45";
    await alchemyAssetTransfers(baseUrl, {
      fromBlock: "0x0",
      toBlock: "latest",
      toAddress: probeRouter,
      category: ["erc20"],
      maxCount: "0x1",
      order: "desc",
    });
    readyCache.set(chainKey, true);
    return true;
  } catch (err) {
    if (env.indexerBudget?.noteError(err)) throw err;
    const disabled = /not enabled|HTTP 403|EAPIs not enabled/i.test(err.message ?? "");
    if (disabled) markAlchemyChainDisabled(chainKey);
    readyCache.set(chainKey, !disabled);
    return !disabled;
  }
}

export async function alchemyReadyChains(env, chains) {
  const ready = [];
  for (const chain of chains) {
    if (await alchemyChainReady(env, chain)) ready.push(chain);
  }
  return ready;
}

export async function alchemyAssetTransfers(baseUrl, params) {
  const result = await alchemyGetAssetTransfers(baseUrl, params);
  await fillMissingBlockTimestamps(baseUrl, result.transfers);
  return result.transfers;
}

export async function alchemyAssetTransfersPage(baseUrl, params) {
  return alchemyGetAssetTransfers(baseUrl, params);
}

/** Indexed ERC-20 history — avoids eth_getLogs crawls (Alchemy Transfers API). */
export async function alchemyGetTokenTransfers(chainKey, address, limit = 200, env = {}) {
  const baseUrl = alchemyBaseUrl(chainKey, env);
  if (!baseUrl) return [];

  const maxPages = Math.min(Math.max(Number(env.alchemyTransferMaxPages) || 2, 1), 3);
  const pageSize = Math.min(Math.max(limit, 1), 1000);
  const common = {
    fromBlock: "0x0",
    toBlock: "latest",
    category: ["erc20"],
    order: "desc",
    withMetadata: true,
    excludeZeroValue: true,
  };

  const [outbound, inbound] = await Promise.all([
    alchemyPaginateAssetTransfers(baseUrl, { ...common, fromAddress: address }, {
      limit: pageSize,
      maxPages,
      pageSize,
      fetchImpl: async (...args) => {
        env.indexerBudget?.noteCall();
        return fetch(...args);
      },
    }),
    alchemyPaginateAssetTransfers(baseUrl, { ...common, toAddress: address }, {
      limit: pageSize,
      maxPages,
      pageSize,
      fetchImpl: async (...args) => {
        env.indexerBudget?.noteCall();
        return fetch(...args);
      },
    }),
  ]);

  return mergeAlchemyTransfers(
    [...outbound.transfers, ...inbound.transfers],
    chainKey,
    limit,
  );
}

const priceCache = new Map();
const PRICED_SYMBOLS = new Set([
  "USDC", "USDT", "DAI", "USDBC", "USDC.E", "USD+", "LUSD", "FRAX", "CRVUSD", "USDE",
  "WETH", "ETH", "WBTC", "BTC",
]);

/** Attach Alchemy Prices API quotes to ERC-20 rows the scorer cannot value by symbol. */
export async function priceEvmTransfers(chainKey, rows, env = {}) {
  const apiKey = env.ALCHEMY_API_KEY?.trim();
  if (!apiKey || !Array.isArray(rows) || !rows.length) return rows;
  const network = {
    ethereum: "eth-mainnet",
    base: "base-mainnet",
    arbitrum: "arb-mainnet",
    optimism: "opt-mainnet",
    polygon: "polygon-mainnet",
    bsc: "bnb-mainnet",
    unichain: "unichain-mainnet",
    linea: "linea-mainnet",
    avalanche: "avax-mainnet",
    scroll: "scroll-mainnet",
  }[chainKey];
  if (!network) return rows;

  const needed = [];
  for (const row of rows) {
    const contract = String(row.contractAddress || "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(contract)) continue;
    if (Number(row.priceUsd) > 0) continue;
    if (PRICED_SYMBOLS.has(String(row.tokenSymbol || "").toUpperCase())) continue;
    const key = `${network}:${contract}`;
    if (!priceCache.has(key) && !needed.includes(contract)) needed.push(contract);
  }
  for (let i = 0; i < needed.length; i += 25) {
    const chunk = needed.slice(i, i + 25);
    try {
      env.indexerBudget?.noteCall();
      const res = await fetch(`https://api.g.alchemy.com/prices/v1/${apiKey}/tokens/by-address`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ addresses: chunk.map((address) => ({ network, address })) }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) {
        for (const address of chunk) priceCache.set(`${network}:${address}`, 0);
        continue;
      }
      const json = await res.json();
      const got = new Set();
      for (const item of json.data ?? []) {
        const address = String(item.address || "").toLowerCase();
        const usd = Number(item.prices?.find((p) => p.currency === "usd")?.value);
        priceCache.set(`${network}:${address}`, Number.isFinite(usd) && usd > 0 ? usd : 0);
        got.add(address);
      }
      for (const address of chunk) {
        if (!got.has(address)) priceCache.set(`${network}:${address}`, 0);
      }
    } catch (err) {
      if (env.indexerBudget?.noteError(err)) throw err;
      for (const address of chunk) priceCache.set(`${network}:${address}`, 0);
    }
  }
  for (const row of rows) {
    const contract = String(row.contractAddress || "").toLowerCase();
    const usd = priceCache.get(`${network}:${contract}`);
    if (usd > 0 && !(Number(row.priceUsd) > 0)) row.priceUsd = usd;
  }
  return rows;
}

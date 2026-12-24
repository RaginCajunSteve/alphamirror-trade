import { parseAbiItem } from "viem";
import { getRpcClient } from "./rpc-client.mjs";
import { alchemyAssetTransfers, alchemyBaseUrl, alchemyTransfersAvailable } from "./alchemy-tokentx.mjs";
import { etherscanAvailable, etherscanGetAccountTxs } from "../etherscan-client.mjs";
import { DISCOVERY_LOOKBACK_SEC } from "./routers.mjs";

const transferEvent = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);

const codeCache = new Map();
const activityCache = new Map();

const DUMMY_ROUTER_MARKERS = ["USDT transfer failed"];
const MIN_ROUTER_BYTECODE_BYTES = 4_000;

function bytecodeHex(code) {
  if (!code || code === "0x" || code === "0x0") return "";
  return code.startsWith("0x") ? code.slice(2) : code;
}

function hexToLatin1(hex) {
  let text = "";
  for (let i = 0; i + 1 < hex.length; i += 2) {
    text += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16));
  }
  return text;
}

export function routerBytecodeLooksReal(code) {
  const hex = bytecodeHex(code);
  if (hex.length / 2 < MIN_ROUTER_BYTECODE_BYTES) return false;
  const text = hexToLatin1(hex);
  return !DUMMY_ROUTER_MARKERS.some((marker) => text.includes(marker));
}

export async function routerHasCode(chain, address, env = {}) {
  const key = `${chain}:${String(address).toLowerCase()}`;
  if (codeCache.has(key)) return codeCache.get(key);
  const client = getRpcClient(chain, env);
  if (!client) {
    codeCache.set(key, false);
    return false;
  }
  try {
    env.indexerBudget?.noteCall();
    const code = await client.getBytecode({ address });
    const ok = routerBytecodeLooksReal(code);
    codeCache.set(key, ok);
    return ok;
  } catch (err) {
    if (env.indexerBudget?.noteError(err)) throw err;
    console.warn(`router-code ${chain} ${String(address).slice(0, 10)}: ${err.message}`);
    codeCache.set(key, false);
    return false;
  }
}

function transferTimestamp(row) {
  const iso = row?.metadata?.blockTimestamp;
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

async function latestAlchemyRouterActivity(chain, address, env) {
  const baseUrl = alchemyBaseUrl(chain, env);
  if (!baseUrl) return 0;
  const router = address;
  let latest = 0;
  for (const filter of [{ toAddress: router }, { fromAddress: router }]) {
    env.indexerBudget?.noteCall();
    const rows = await alchemyAssetTransfers(baseUrl, {
      fromBlock: "0x0",
      toBlock: "latest",
      category: ["erc20"],
      maxCount: "0x1",
      order: "desc",
      withMetadata: true,
      ...filter,
    }, { env });
    for (const row of rows) latest = Math.max(latest, transferTimestamp(row));
  }
  return latest;
}

async function latestRpcRouterActivity(chain, address, env) {
  const client = getRpcClient(chain, env);
  if (!client) return 0;
  env.indexerBudget?.noteCall();
  const latest = await client.getBlockNumber();
  const lookback = 8_000n;
  const fromBlock = latest > lookback ? latest - lookback : 0n;
  const router = address;
  let newest = 0n;
  for (const args of [{ to: router }, { from: router }]) {
    env.indexerBudget?.noteCall();
    const logs = await client.getLogs({
      event: transferEvent,
      args,
      fromBlock,
      toBlock: latest,
    });
    for (const log of logs) {
      if (log.blockNumber > newest) newest = log.blockNumber;
    }
  }
  if (newest === 0n) return 0;
  env.indexerBudget?.noteCall();
  const block = await client.getBlock({ blockNumber: newest });
  return Number(block.timestamp) || 0;
}

export async function routerHasRecentActivity(chain, address, env = {}, nowSec = Math.floor(Date.now() / 1000)) {
  const key = `${chain}:${String(address).toLowerCase()}`;
  if (activityCache.has(key)) return activityCache.get(key);
  try {
    let latest = 0;
    if (alchemyTransfersAvailable(env, chain)) {
      latest = await latestAlchemyRouterActivity(chain, address, env);
    }
    if (!latest) latest = await latestRpcRouterActivity(chain, address, env);
    if (!latest && etherscanAvailable(env, chain)) {
      env.indexerBudget?.noteCall();
      const txs = await etherscanGetAccountTxs(env, chain, address, 5);
      const router = String(address).toLowerCase();
      for (const tx of txs ?? []) {
        if (tx.to?.toLowerCase() !== router) continue;
        latest = Math.max(latest, Number(tx.timeStamp) || 0);
      }
    }
    const ok = latest > 0 && nowSec - latest <= DISCOVERY_LOOKBACK_SEC;
    activityCache.set(key, ok);
    return ok;
  } catch (err) {
    if (env.indexerBudget?.noteError(err)) throw err;
    console.warn(`router-activity ${chain} ${String(address).slice(0, 10)}: ${err.message}`);
    activityCache.set(key, false);
    return false;
  }
}

export async function verifiedDiscoveryRouters(chain, routers, env = {}) {
  const verified = [];
  for (const router of routers ?? []) {
    if (!(await routerHasCode(chain, router, env))) {
      console.warn(`skip dummy or no-code discovery router ${chain} ${router}`);
      continue;
    }
    if (!(await routerHasRecentActivity(chain, router, env))) {
      console.warn(`skip stale discovery router ${chain} ${router}`);
      continue;
    }
    verified.push(router);
  }
  return verified;
}

export function clearRouterCodeCache() {
  codeCache.clear();
  activityCache.clear();
}

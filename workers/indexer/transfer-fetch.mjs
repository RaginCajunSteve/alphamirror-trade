import { etherscanAvailable, etherscanGetTokenTxs } from "../etherscan-client.mjs";
import { alchemyGetTokenTransfers, alchemyTransfersAvailable } from "./alchemy-tokentx.mjs";
import { rpcGetTokenTransfers } from "./rpc-tokentx.mjs";
import {
  ALCHEMY_PRIMARY_CHAINS,
  ETHERSCAN_CHAINS,
} from "./routers.mjs";

const TOKEN_TX_PAGE_SIZE = 100;

/**
 * Transfer history routing:
 *   Alchemy getAssetTransfers on supported EVM chains
 *   Etherscan tokentx fallback
 *   Public RPC eth_getLogs fallback when allowed
 */
export async function getWalletTokenTransfers(env, chain, address, limits = {}) {
  if (ALCHEMY_PRIMARY_CHAINS.includes(chain) && alchemyTransfersAvailable(env, chain)) {
    try {
      const rows = await alchemyGetTokenTransfers(
        chain,
        address,
        limits.transferLimit ?? 200,
        env,
      );
      return { rows, source: "alchemy" };
    } catch (err) {
      if (env.indexerBudget?.noteError(err)) throw err;
      console.warn(`alchemy ${chain} ${address.slice(0, 10)}: ${err.message}`);
    }
  }

  if (ETHERSCAN_CHAINS.includes(chain) && etherscanAvailable(env, chain)) {
    const chainRows = [];
    const maxPages = limits.maxTokenTxPages ?? 4;
    for (let page = 1; page <= maxPages; page++) {
      try {
        const batch = await etherscanGetTokenTxs(env, chain, address, {
          page,
          offset: TOKEN_TX_PAGE_SIZE,
        });
        if (!batch.length) break;
        chainRows.push(...batch.map((t) => ({ ...t, chain })));
        if (batch.length < TOKEN_TX_PAGE_SIZE) break;
        if (limits.etherscanPageDelayMs > 0) {
          await new Promise((r) => setTimeout(r, limits.etherscanPageDelayMs));
        }
      } catch (err) {
        if (env.indexerBudget?.noteError(err)) throw err;
        console.warn(`tokentx ${chain} ${address.slice(0, 10)} p${page}: ${err.message}`);
        break;
      }
    }
    if (chainRows.length) return { rows: chainRows, source: "etherscan" };
  }

  if (limits.skipRpcChains?.includes(chain)) {
    return { rows: [], source: "skipped-no-index" };
  }

  const rows = await rpcGetTokenTransfers(
    chain,
    address,
    limits.transferLimit ?? 200,
    env,
    limits,
  );
  return { rows, source: "rpc-logs" };
}

export function baseIndexingAvailable(env) {
  return (
    alchemyTransfersAvailable(env, "base") ||
    env.ETHERSCAN_BASE_ENABLED === "1" ||
    env.ETHERSCAN_BASE_ENABLED === "true"
  );
}

function stackLabel(env, chain) {
  if (ALCHEMY_PRIMARY_CHAINS.includes(chain) && alchemyTransfersAvailable(env, chain)) {
    return "alchemy";
  }
  if (ETHERSCAN_CHAINS.includes(chain) && etherscanAvailable(env, chain)) {
    return "etherscan";
  }
  if (chain === "base" && baseIndexingAvailable(env)) return "etherscan";
  return "rpc-fallback";
}

export function indexerDataStack(env) {
  const stack = {};
  for (const chain of ALCHEMY_PRIMARY_CHAINS) {
    stack[chain] = stackLabel(env, chain);
  }
  stack.baseDiscovery = alchemyTransfersAvailable(env, "base")
    ? "alchemy-router"
    : "rpc-router-crawl";
  stack.alchemyDiscovery = ALCHEMY_PRIMARY_CHAINS.filter((c) =>
    alchemyTransfersAvailable(env, c),
  ).map((c) => `${c}:alchemy-router`);
  return stack;
}

import { etherscanAvailable, etherscanGetAccountTxs } from "../etherscan-client.mjs";
import { discoverFromRoutersAlchemy } from "./alchemy-discover.mjs";
import { alchemyChainReady } from "./alchemy-tokentx.mjs";
import { verifiedDiscoveryRouters } from "./router-code.mjs";
import { discoverFromRoutersRpc } from "./rpc-discover.mjs";
import { getWalletTokenTransfers } from "./transfer-fetch.mjs";
import {
  ALCHEMY_DISCOVERY_CHAINS,
  DISCOVERY_ROUTERS,
  ETHERSCAN_CHAINS,
  ETHERSCAN_DISCOVERY_CHAINS,
  RPC_PRIMARY_CHAINS,
  WATCH_CHAINS,
} from "./routers.mjs";
import { stripRetiredCandidate, stripRetiredChains } from "../../lib/indexer/shared/retired-chains.mjs";
import { isBurnAddress } from "../../lib/indexer/shared/burn-addresses.mjs";

export {
  ALCHEMY_DISCOVERY_CHAINS,
  DISCOVERY_ROUTERS,
  ETHERSCAN_CHAINS,
  ETHERSCAN_DISCOVERY_CHAINS,
  RPC_PRIMARY_CHAINS,
};

function isValidWallet(addr) {
  // Reject the zero address, burn addresses, and precompiles (mints/burns are not traders).
  return typeof addr === "string" && /^0x[0-9a-fA-F]{40}$/.test(addr) && !isBurnAddress(addr);
}

async function discoverFromRoutersEtherscan(env, perRouter = 40, skipChains = new Set()) {
  const found = new Map();

  for (const chain of ETHERSCAN_DISCOVERY_CHAINS) {
    if (skipChains.has(chain)) continue;
    if (!etherscanAvailable(env, chain)) continue;
    for (const router of await verifiedDiscoveryRouters(chain, DISCOVERY_ROUTERS[chain] ?? [], env)) {
      env.indexerBudget?.noteCall();
      try {
        const txs = await etherscanGetAccountTxs(env, chain, router, 100);
        const routerLower = router.toLowerCase();
        for (const tx of txs) {
          if (tx.to?.toLowerCase() !== routerLower) continue;
          const from = tx.from?.toLowerCase();
          if (!isValidWallet(from)) continue;
          const row = found.get(from) ?? { address: from, chains: new Set(), lastSeen: 0 };
          row.chains.add(chain);
          row.lastSeen = Math.max(row.lastSeen, tx.timeStamp ?? 0);
          found.set(from, row);
          if (found.size >= perRouter * 4) break;
        }
      } catch (err) {
        if (env.indexerBudget?.noteError(err)) throw err;
        console.warn(`etherscan-discover ${chain} ${router.slice(0, 10)}: ${err.message}`);
      }
    }
  }

  return [...found.values()].map((r) => ({
    address: r.address,
    chains: [...r.chains],
    lastSeen: r.lastSeen,
    source: "etherscan-router",
  }));
}

/**
 * Discovery stack:
 *   Alchemy inbound router transfers on supported EVM chains
 *   Etherscan txlist when Alchemy is unavailable
 *   Public RPC crawl as the last fallback
 */
export async function discoverFromRouters(env, perRouter = 50) {
  const alchemyLists = [];
  const alchemyCovered = new Set();
  const rpcFallback = [];
  for (const chain of ALCHEMY_DISCOVERY_CHAINS) {
    if (await alchemyChainReady(env, chain)) {
      alchemyCovered.add(chain);
      alchemyLists.push(await discoverFromRoutersAlchemy(env, chain, perRouter));
    } else if (RPC_PRIMARY_CHAINS.includes(chain)) {
      rpcFallback.push(chain);
    }
  }

  const etherscan = await discoverFromRoutersEtherscan(env, perRouter, alchemyCovered);
  if (rpcFallback.length) {
    alchemyLists.push(await discoverFromRoutersRpc(env, perRouter, rpcFallback));
  }

  return mergeCandidates(etherscan, ...alchemyLists);
}

/** Expand via token transfer counterparties — chain-aware API selection. */
export async function expandViaCounterparties(env, seeds, limit = 120) {
  const found = new Map();
  for (const seed of seeds.slice(0, 20)) {
    for (const chain of seed.chains ?? WATCH_CHAINS) {
      let txs = [];
      env.indexerBudget?.noteCall();
      try {
        const result = await getWalletTokenTransfers(env, chain, seed.address, {
          maxTokenTxPages: 1,
          transferLimit: 80,
          etherscanPageDelayMs: 0,
          rpcMaxChunks: { base: 80, ethereum: 12, arbitrum: 12 },
        });
        txs = result.rows;

        for (const tx of txs) {
          for (const addr of [tx.from, tx.to]) {
            const lower = addr?.toLowerCase();
            if (!isValidWallet(lower) || lower === seed.address.toLowerCase()) continue;
            const row = found.get(lower) ?? {
              address: lower,
              chains: new Set(),
              lastSeen: 0,
            };
            row.chains.add(chain);
            row.lastSeen = Math.max(row.lastSeen, tx.timeStamp ?? 0);
            found.set(lower, row);
            if (found.size >= limit) break;
          }
          if (found.size >= limit) break;
        }
      } catch (err) {
        if (env.indexerBudget?.noteError(err)) throw err;
        console.warn(`expand ${chain} ${seed.address.slice(0, 10)}: ${err.message}`);
      }
      if (found.size >= limit) break;
    }
    if (found.size >= limit) break;
  }

  return [...found.values()].map((r) => ({
    address: r.address,
    chains: [...r.chains],
    lastSeen: r.lastSeen,
    source: "counterparty",
  }));
}

export function mergeCandidates(...lists) {
  const map = new Map();
  for (const list of lists) {
    for (const row of list) {
      if (!row || isBurnAddress(row.address)) continue;
      const key = isValidWallet(row.address) ? row.address.toLowerCase() : row.address;
      const prev = map.get(key);
      if (!prev) {
        map.set(key, {
          address: key,
          chains: [...new Set(row.chains ?? [])],
          lastSeen: row.lastSeen ?? 0,
          hits: row.hits ?? 0,
          sources: new Set(row.sources ?? [row.source ?? "unknown"]),
        });
        continue;
      }
      prev.chains = [...new Set([...prev.chains, ...(row.chains ?? [])])];
      prev.lastSeen = Math.max(prev.lastSeen, row.lastSeen ?? 0);
      prev.hits = Math.max(prev.hits ?? 0, row.hits ?? 0);
      for (const src of row.sources ?? [row.source ?? "unknown"]) prev.sources.add(src);
    }
  }
  return [...map.values()]
    .map((r) =>
      stripRetiredCandidate({
        address: r.address,
        chains: stripRetiredChains(r.chains.length ? r.chains : WATCH_CHAINS),
        lastSeen: r.lastSeen,
        ...(r.hits ? { hits: r.hits } : {}),
        sources: [...r.sources],
      }),
    )
    .filter(Boolean);
}

export function candidatesFromMirrors(mirrors = []) {
  const rows = [];
  for (const m of mirrors) {
    const addr = m.alphaWallet?.toLowerCase();
    if (!isValidWallet(addr)) continue;
    const chains = stripRetiredChains(m.allowedChains?.length ? m.allowedChains : WATCH_CHAINS);
    if (chains.length === 0) continue;
    rows.push({
      address: addr,
      chains,
      lastSeen: Math.floor(Date.now() / 1000),
      source: "mirror",
    });
  }
  return rows;
}
import { executeBaseMirrorSwap } from "./base-swap.mjs";
import { eligibleMirrors, keeperVerifier } from "../lib/subscription-status.ts";
import { entryHashes, knownTradeKeys, pruneWatcherEntry, tradeKey } from "../lib/mirror-queue-dedupe.mjs";
import {
  assetKey,
  fetchPaperPrices,
  markPaperExecutions,
  paperAssetFor,
  paperEntryFields,
  priceSourceOf,
} from "./paper-pnl.mjs";
/**
 * Cloudflare Cron Worker — watcher tick + keeper execution.
 * Deploy: npx wrangler deploy -c wrangler.keeper.jsonc
 */

import {
  createPublicClient,
  createWalletClient,
  fallback,
  getAddress,
  http,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  WATCH_CHAIN_KEYS,
  WATCH_VIEM_CHAINS,
  canExecuteLiveOnChain,
  executionRouterAddress,
  executionRpcUrlsFor,
  executionViemChainFor,
  watchRpcUrls,
} from "./chain-config.mjs";
import {
  etherscanApiKey,
  etherscanAvailable,
  etherscanGetOutgoingTxs,
  etherscanGetTransactionCount,
} from "./etherscan-client.mjs";

const RPC_TIMEOUT_MS = 8_000;

const watchClientCache = new Map();
const executionClientCache = new Map();

function getExecutionClients(chainKey, env, pk) {
  if (!pk) return null;
  const router = executionRouterAddress(chainKey, env);
  const viemChain = executionViemChainFor(chainKey);
  if (!router || !viemChain) return null;

  const cacheKey = `${chainKey}:${router}:${executionRpcUrlsFor(chainKey, env).join(",")}`;
  if (executionClientCache.has(cacheKey)) {
    return executionClientCache.get(cacheKey);
  }

  const account = privateKeyToAccount(pk.startsWith("0x") ? pk : `0x${pk}`);
  const transport = fallback(
    executionRpcUrlsFor(chainKey, env).map((url) =>
      http(url, { timeout: RPC_TIMEOUT_MS, retryCount: 0 }),
    ),
  );
  const clients = {
    router,
    walletClient: createWalletClient({ account, chain: viemChain, transport }),
    publicClient: createPublicClient({ chain: viemChain, transport }),
  };
  executionClientCache.set(cacheKey, clients);
  return clients;
}

function getWatchClient(chainKey, env) {
  const cacheKey = `${chainKey}:${watchRpcUrls(chainKey, env).join(",")}`;
  if (watchClientCache.has(cacheKey)) return watchClientCache.get(cacheKey);
  const viemChain = WATCH_VIEM_CHAINS[chainKey];
  if (!viemChain) return null;
  const client = createPublicClient({
    chain: viemChain,
    transport: fallback(
      watchRpcUrls(chainKey, env).map((url) =>
        http(url, { timeout: RPC_TIMEOUT_MS, retryCount: 0 }),
      ),
    ),
  });
  watchClientCache.set(cacheKey, client);
  return client;
}

async function kvGet(kv, key, fallbackValue) {
  const row = await kv.get(key, "json");
  return row ?? fallbackValue;
}

async function kvPut(kv, key, data) {
  await kv.put(key, JSON.stringify(data));
}

async function getWalletTxCount(chain, wallet, env) {
  if (etherscanAvailable(env, chain)) {
    try {
      const count = await etherscanGetTransactionCount(env, chain, wallet);
      if (count != null) return { count, source: "etherscan" };
    } catch (err) {
      console.warn(`etherscan txCount ${chain}:${wallet.slice(0, 10)}…: ${err.message}`);
    }
  }

  const client = getWatchClient(chain, env);
  if (!client) return null;
  try {
    const count = Number(await client.getTransactionCount({ address: wallet }));
    return { count, source: "rpc" };
  } catch {
    return null;
  }
}

async function rpcRecentOutgoingTxHashes(chain, wallet, env, limit = 5) {
  const client = getWatchClient(chain, env);
  if (!client) return [];
  const latest = await client.getBlockNumber();
  const lookback = 10n;
  const fromBlock = latest > lookback ? latest - lookback : 0n;
  const padded = `0x${wallet.toLowerCase().replace(/^0x/, "").padStart(64, "0")}`;
  const logs = await client.getLogs({
    fromBlock,
    toBlock: latest,
    topics: ["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", padded],
  });
  const hashes = [];
  const seen = new Set();
  for (const log of [...logs].reverse()) {
    const hash = log.transactionHash;
    if (!hash || seen.has(hash)) continue;
    seen.add(hash);
    hashes.push(hash);
    if (hashes.length >= limit) break;
  }
  return hashes;
}

async function watcherTick(kv, env) {
  const mirrors = (await kvGet(kv, "mirrors.json", [])).filter((m) => m.status === "active");
  const state = await kvGet(kv, "watcher-state.json", {});
  const queue = await kvGet(kv, "mirror-queue.json", []);
  let queued = 0;

  const pairs = new Map();
  for (const m of mirrors) {
    try {
      const wallet = getAddress(m.alphaWallet.toLowerCase());
      for (const chain of m.allowedChains ?? ["base"]) {
        if (!WATCH_CHAIN_KEYS.includes(chain)) continue;
        pairs.set(`${chain}:${wallet}`, { wallet, chain });
      }
    } catch {
      /* skip invalid */
    }
  }

  for (const { wallet, chain } of pairs.values()) {
    const result = await getWalletTxCount(chain, wallet, env);
    if (!result) continue;

    const { count: txCount, source } = result;
    const key = `${chain}:${wallet}`;
    const prev = state[key];
    state[key] = txCount;

    if (prev !== undefined && txCount > prev) {
      const delta = txCount - prev;
      const entry = {
        id: `mq-${Date.now().toString(36)}`,
        alphaWallet: wallet,
        chain,
        newTransfers: delta,
        timestamp: new Date().toISOString(),
        status: "queued",
        watchSource: source,
      };

      if (etherscanAvailable(env, chain)) {
        try {
          const txs = await etherscanGetOutgoingTxs(env, chain, wallet, delta);
          if (txs.length > 0) {
            entry.txHashes = txs.map((tx) => tx.hash);
            entry.alphaTxHash = txs[0].hash;
          }
        } catch (err) {
          console.warn(`etherscan txlist ${chain}:${wallet.slice(0, 10)}…: ${err.message}`);
        }
      }
      if (!entry.alphaTxHash) {
        try {
          const hashes = await rpcRecentOutgoingTxHashes(chain, wallet, env, Math.min(delta, 5));
          if (hashes.length > 0) {
            entry.txHashes = hashes;
            entry.alphaTxHash = hashes[0];
          }
        } catch (err) {
          console.warn(`rpc tx scan ${chain}:${wallet.slice(0, 10)}…: ${err.message ?? err}`);
        }
      }

      // Skip trades the Alchemy webhook (or an earlier tick) already queued or executed.
      const known = knownTradeKeys(queue, await kvGet(kv, "mirror-executions.json", []));
      const fresh = pruneWatcherEntry(entry, known);
      if (!fresh) continue;

      queue.push(fresh);
      queued++;
    }
  }

  await kvPut(kv, "watcher-state.json", state);
  await kvPut(kv, "mirror-queue.json", queue.slice(-100));
  return queued;
}

async function keeperTick(kv, env) {
  const pending = (await kvGet(kv, "mirror-queue.json", [])).filter((e) => e.status === "queued");
  if (pending.length === 0) return 0;

  const mirrors = await eligibleMirrors(
    await kvGet(kv, "mirrors.json", []),
    () => kvGet(kv, "subscriptions.json", []),
    keeperVerifier(env.STRIPE_SECRET_KEY, {
      read: key => kvGet(kv, key, null),
      write: (key, entry) => kv.put(key, JSON.stringify(entry), { expirationTtl: 3600 }),
    }, env.MAIN_APP),
  );
  const executions = await kvGet(kv, "mirror-executions.json", []);
  const queue = await kvGet(kv, "mirror-queue.json", []);
  const pk = env.MIRROR_KEEPER_PRIVATE_KEY;

  // Prefetch real prices for paper fills (one batched lookup per tick).
  const paperAssets = [];
  for (const entry of pending) {
    const a = String(entry.alphaWallet ?? "").toLowerCase();
    for (const m of mirrors) {
      if (m.status === "active" && m.mode === "paper" && String(m.alphaWallet).toLowerCase() === a &&
          (m.allowedChains ?? []).includes(entry.chain)) {
        paperAssets.push(paperAssetFor(entry, entry.chain));
      }
    }
  }
  const paperPrices = paperAssets.length
    ? await fetchPaperPrices(paperAssets, env.ALCHEMY_API_KEY)
    : new Map();

  let processed = 0;
  for (const entry of pending) {
    const alpha = entry.alphaWallet.toLowerCase();
    const matches = mirrors.filter(
      (m) =>
        m.status === "active" &&
        m.alphaWallet.toLowerCase() === alpha &&
        (m.allowedChains ?? []).includes(entry.chain),
    );
    if (matches.length === 0) continue;

    let queueStatus = "simulated";
    const hashes = entryHashes(entry);
    for (const mirror of matches) {
      // Same alpha tx already executed for this mirror (webhook + poll race): do not execute twice.
      if (hashes.length && executions.some((ex) =>
        ex.mirrorId === mirror.id &&
        entryHashes(ex).some((h) => hashes.some((x) => tradeKey(ex.chain, ex.alphaWallet, h) === tradeKey(entry.chain, alpha, x))))) {
        continue;
      }
      const tradeUsd = Math.min(
        mirror.perTradeCapUsd,
        mirror.perTradeCapUsd * (mirror.userRatioPct / 100) * entry.newTransfers,
      );
      const live = mirror.mode === "live";
      const supported = live && canExecuteLiveOnChain(entry.chain, mirror.mode, env);
      const execClients = supported && getExecutionClients(entry.chain, env, pk);
      const exec = {
        id: `ex-${Date.now().toString(36)}`,
        mirrorId: mirror.id,
        userAddress: mirror.userAddress,
        alphaWallet: mirror.alphaWallet,
        chain: entry.chain,
        mode: mirror.mode,
        queueId: entry.id,
        tradeUsd: Math.round(tradeUsd * 100) / 100,
        pnlUsd: 0,
        platformFeeUsd: 0,
        timestamp: new Date().toISOString(),
        status: live && !supported ? "pending_chain" : "simulated",
      };
      if (entry.alphaTxHash) exec.alphaTxHash = entry.alphaTxHash;
      if (Array.isArray(entry.txHashes) && entry.txHashes.length) exec.txHashes = entry.txHashes;
      if (entry.tokenAddress) exec.tokenAddress = entry.tokenAddress;
      if (entry.tokenSymbol) exec.tokenSymbol = entry.tokenSymbol;
      if (!execClients && !live) {
        const asset = paperAssetFor(entry, entry.chain);
        Object.assign(exec, paperEntryFields({
          tradeUsd: exec.tradeUsd,
          asset,
          priceUsd: paperPrices.get(assetKey(asset)) ?? null,
          priceSource: priceSourceOf(paperPrices, asset),
        }));
        if (String(entry.chain).toLowerCase() === "xrpl") {
          exec.paperLabel = "Paper / Simulated — no on-chain XRPL transaction";
          if (entry.txType) exec.txType = entry.txType;
        }
      }

      if (execClients) {
        try {
          await executeBaseMirrorSwap({
            entry, exec, ...execClients, routerAddress: execClients.router, apiKey: env.ZERO_EX_API_KEY, env,
          });
        } catch (err) {
          exec.status = "failed";
          exec.error = err instanceof Error ? err.message : String(err);
          console.error(`keeper execute failed chain=${entry.chain} mirror=${mirror.id}: ${exec.error}`);
        }
      }

      executions.push(exec);
      if (exec.status === "failed") queueStatus = "failed";
      else if (queueStatus !== "failed" && exec.status !== "simulated") queueStatus = exec.status;
      processed++;
    }

    const qIdx = queue.findIndex((q) => q.id === entry.id);
    if (qIdx >= 0) queue[qIdx].status = queueStatus;
  }

  await kvPut(kv, "mirror-executions.json", executions.slice(-500));
  await kvPut(kv, "mirror-queue.json", queue);
  return processed;
}

async function markOpenPaperTrades(kv, env) {
  const executions = await kvGet(kv, "mirror-executions.json", []);
  const before = JSON.stringify(executions);
  const changed = await markPaperExecutions(executions, env);
  if (changed && JSON.stringify(executions) !== before) {
    await kvPut(kv, "mirror-executions.json", executions);
  }
  return changed;
}

export { watcherTick, keeperTick, markOpenPaperTrades };

const worker = {
  async scheduled(event, env, ctx) {
    const kv = env.DATA_KV;
    if (!kv) return;
    ctx.waitUntil(
      (async () => {
        const queued = await watcherTick(kv, env);
        const processed = await keeperTick(kv, env);
        const marked = await markOpenPaperTrades(kv, env);
        const scan = etherscanApiKey(env) ? "etherscan+rpc" : "rpc";
        console.log(`pipeline queued=${queued} processed=${processed} marked=${marked} watch=${scan}`);
      })(),
    );
  },
};
export default worker;

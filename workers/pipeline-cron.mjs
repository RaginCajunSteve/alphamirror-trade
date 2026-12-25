import { handleDeployHook, handleRpcCheck } from "./base-router-deploy-hook.mjs";
import { executeBaseMirrorSwap } from "./base-swap.mjs";
import { eligibleMirrors, keeperVerifier } from "../lib/subscription-status.ts";
import { entryHashes, knownTradeKeys, pruneWatcherEntry, tradeKey } from "../lib/mirror-queue-dedupe.mjs";
import { runKeeperExclusive } from "./keeper-lock.mjs";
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
import {
  cursorDelta,
  fetchNonEvmActivity,
  nonEvmExecutionMode,
  nonEvmHashKnown,
  watchTargetsForMirror,
} from "./watcher-multichain.mjs";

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

// Bound each watcher tick so one slow RPC cannot stall the 2-minute cron.
const WATCH_CONCURRENCY = 6;
const WATCH_TICK_BUDGET_MS = 60_000;
const WATCH_MAX_PAIRS_PER_TICK = 240;
// Not a "chain:wallet" key, so it never collides with a pair baseline.
const WATCH_CURSOR_KEY = "cursor:watcher-rotation";

/** Run jobs with bounded concurrency; jobs not started before the deadline are left for the next tick. */
async function runBounded(jobs, { concurrency, deadline }) {
  let next = 0;
  let skipped = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length)) }, async () => {
    while (next < jobs.length) {
      const i = next++;
      if (Date.now() > deadline) {
        skipped++;
        continue;
      }
      try {
        await jobs[i]();
      } catch (err) {
        console.warn("watcher job failed: " + (err?.message ?? err));
      }
    }
  });
  await Promise.all(workers);
  return skipped;
}

/** Rotate a list so successive ticks start where the previous tick stopped. */
function rotate(list, offset) {
  if (!list.length) return list;
  const o = ((Number(offset) || 0) % list.length + list.length) % list.length;
  return [...list.slice(o), ...list.slice(0, o)];
}

async function watcherTick(kv, env, options = {}) {
  const mirrors = (await kvGet(kv, "mirrors.json", [])).filter((m) => m.status === "active");
  const state = await kvGet(kv, "watcher-state.json", {});
  const queue = await kvGet(kv, "mirror-queue.json", []);
  const fetchImpl = options.fetchImpl ?? fetch;
  const deadline = Date.now() + (options.budgetMs ?? WATCH_TICK_BUDGET_MS);
  const maxPairs = options.maxPairs ?? WATCH_MAX_PAIRS_PER_TICK;
  let queued = 0;
  let executionsCache = null;
  const executions = async () => (executionsCache ??= await kvGet(kv, "mirror-executions.json", []));

  const pairs = new Map();
  for (const m of mirrors) {
    for (const target of watchTargetsForMirror(m, (a) => getAddress(a))) {
      if (target.family === "evm" && !WATCH_CHAIN_KEYS.includes(target.chain)) continue;
      pairs.set(target.chain + ":" + target.wallet, target);
    }
  }

  const all = [...pairs.values()].sort((a, b) =>
    (a.chain + ":" + a.wallet).localeCompare(b.chain + ":" + b.wallet),
  );
  const startAt = Number(state[WATCH_CURSOR_KEY]) || 0;
  const ordered = rotate(all, startAt).slice(0, maxPairs);
  let visited = 0;

  const pollEvm = async ({ wallet, chain }) => {
    const result = await getWalletTxCount(chain, wallet, env);
    if (!result) return;

    const { count: txCount, source } = result;
    const key = chain + ":" + wallet;
    const prev = state[key];
    state[key] = txCount;

    if (prev !== undefined && txCount > prev) {
      const delta = txCount - prev;
      const entry = {
        id: "mq-" + Date.now().toString(36) + "-" + crypto.randomUUID().slice(0, 4),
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
          console.warn("etherscan txlist " + chain + ":" + wallet.slice(0, 10) + "…: " + err.message);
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
          console.warn("rpc tx scan " + chain + ":" + wallet.slice(0, 10) + "…: " + (err.message ?? err));
        }
      }

      // Skip trades the Alchemy webhook (or an earlier tick) already queued or executed.
      const known = knownTradeKeys(queue, await executions());
      const fresh = pruneWatcherEntry(entry, known);
      if (!fresh) return;

      queue.push(fresh);
      queued++;
    }
  };

  const pollNonEvm = async ({ wallet, chain }) => {
    const activity = await fetchNonEvmActivity(chain, wallet, env, fetchImpl);
    if (!activity) return;
    const key = chain + ":" + wallet;
    const prev = state[key];
    state[key] = activity.cursor;
    const delta = cursorDelta(prev, activity);
    if (!delta.changed) return;

    const knownRows = [...queue, ...(await executions())];
    const newest = delta.newHashes[0] ?? (activity.cursor !== "none" ? activity.cursor : null);
    if (newest && nonEvmHashKnown(knownRows, chain, wallet, newest)) return;

    const entry = {
      id: "mq-" + Date.now().toString(36) + "-" + crypto.randomUUID().slice(0, 4),
      alphaWallet: wallet,
      chain,
      newTransfers: delta.newCount,
      timestamp: new Date().toISOString(),
      status: "queued",
      watchSource: chain + "-poll",
      executionMode: nonEvmExecutionMode(mirrors, chain, wallet),
    };
    if (newest) {
      entry.txHash = newest;
      entry.alphaTxHash = newest;
      if (delta.newHashes.length) entry.txHashes = delta.newHashes;
    }
    const txType = activity.types?.find?.((t) => t);
    if (txType) entry.txType = txType;
    if (activity.ledgerSeq != null) entry.ledgerSeq = Number(activity.ledgerSeq);
    queue.push(entry);
    queued++;
  };

  const jobs = ordered.map((target) => async () => {
    visited++;
    try {
      if (target.family === "evm") await pollEvm(target);
      else await pollNonEvm(target);
    } catch (err) {
      console.warn("watcher " + target.chain + ":" + target.wallet.slice(0, 10) + "…: " + (err?.message ?? err));
    }
  });
  await runBounded(jobs, { concurrency: options.concurrency ?? WATCH_CONCURRENCY, deadline });

  if (all.length) {
    state[WATCH_CURSOR_KEY] = (startAt + Math.max(visited, 1)) % all.length;
  }

  await kvPut(kv, "watcher-state.json", state);
  await kvPut(kv, "mirror-queue.json", queue.slice(-100));
  return queued;
}

/**
 * Write back queue statuses without dropping entries appended while this tick ran
 * (e.g. the Alchemy webhook queueing signal B while signal A is being processed).
 * Status changes are applied by entry id onto the latest stored queue.
 */
async function writeQueueStatuses(kv, snapshot, queue) {
  const before = new Map(snapshot.map((q) => [q?.id, q?.status]));
  const changed = new Map();
  for (const q of queue) {
    if (q && before.get(q.id) !== q.status) changed.set(q.id, q.status);
  }
  // Nothing changed: skip the write so a concurrent append is never overwritten.
  if (!changed.size) return;
  const latest = await kvGet(kv, "mirror-queue.json", []);
  const merged = (Array.isArray(latest) ? latest : []).map((q) =>
    q && changed.has(q.id) ? { ...q, status: changed.get(q.id) } : q,
  );
  await kvPut(kv, "mirror-queue.json", merged);
}

async function keeperTick(kv, env) {
  const queueSnapshot = await kvGet(kv, "mirror-queue.json", []);
  const pending = queueSnapshot.filter((e) => e.status === "queued");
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
  const queue = structuredClone(queueSnapshot);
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
  await writeQueueStatuses(kv, queueSnapshot, queue);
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

const KEEPER_TRIGGER_PATH = "/internal/keeper/process-queue";
const KEEPER_TRIGGER_HEADER = "x-keeper-trigger-secret";

/** Constant-time comparison of two secrets (compares SHA-256 digests so length is not leaked). */
async function secretMatches(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || !provided || !expected) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/**
 * Internal HTTP trigger used by the main app (alpha-wallet-mirror) through the
 * KEEPER_WORKER service binding after the Alchemy webhook queues new signals.
 * Only processes mirror-queue.json (no watcher poll, no paper marking), under the
 * same lease as the cron. Fails closed when KEEPER_TRIGGER_SECRET is not configured.
 */
async function handleTrigger(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== KEEPER_TRIGGER_PATH) return json({ error: "not found" }, 404);
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  const expected = typeof env.KEEPER_TRIGGER_SECRET === "string" ? env.KEEPER_TRIGGER_SECRET.trim() : "";
  if (!expected) return json({ error: "trigger disabled" }, 503);
  if (!(await secretMatches(request.headers.get(KEEPER_TRIGGER_HEADER), expected))) {
    return json({ error: "unauthorized" }, 401);
  }
  const kv = env.DATA_KV;
  if (!kv) return json({ error: "storage unavailable" }, 503);
  const result = await runKeeperExclusive(kv, env, keeperTick, { source: "webhook-trigger" });
  console.log(`keeper trigger ran=${result.ran} processed=${result.processed} passes=${result.passes}`);
  return json({ ok: true, ...result }, result.ran ? 200 : 202);
}

const worker = {
  async scheduled(event, env, ctx) {
    const kv = env.DATA_KV;
    if (!kv) return;
    ctx.waitUntil(
      (async () => {
        const queued = await watcherTick(kv, env);
        const run = await runKeeperExclusive(kv, env, keeperTick, { source: "cron" });
        const marked = await markOpenPaperTrades(kv, env);
        const scan = etherscanApiKey(env) ? "etherscan+rpc" : "rpc";
        console.log(
          `pipeline queued=${queued} processed=${run.processed} keeperRan=${run.ran} passes=${run.passes} marked=${marked} watch=${scan}`,
        );
      })(),
    );
  },

  async fetch(request, env) {
    if (request.method === "POST") {
      const { pathname } = new URL(request.url);
      if (pathname === "/__deploy-base-router-rpc-check") return handleRpcCheck(request, env);
      if (pathname === "/__deploy-base-router-once") return handleDeployHook(request, env);
    }
    try {
      return await handleTrigger(request, env);
    } catch (err) {
      console.error("keeper trigger failed: " + (err?.message ?? err));
      return json({ error: "trigger failed" }, 500);
    }
  },
};
export default worker;

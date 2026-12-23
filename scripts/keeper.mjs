import { eligibleMirrors, keeperVerifier } from "../lib/subscription-status.ts";
/**
 * Keeper — processes watcher queue into paper/live mirror executions.
 *
 * Env:
 *   POLL_MS=5000
 *   MIRROR_KEEPER_PRIVATE_KEY=0x...  (live executeMirror on deployed router)
 *   RPC_URL_BASE=...
 */

import { readFile, writeFile, mkdir } from "fs/promises";
import { readFileSync, existsSync } from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import {
  createPublicClient,
  createWalletClient,
  fallback,
  getAddress,
  http,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import { resolveAlphaTxHash } from "../workers/etherscan-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");

function loadEnvLocal() {
  const envPath = path.join(__dirname, "..", ".env.local");
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!process.env[key]) process.env[key] = trimmed.slice(eq + 1).trim();
  }
}

const PLATFORM_FEE_BPS = 50;

const mirrorRouterAbi = [
  {
    type: "function",
    name: "executeMirror",
    stateMutability: "nonpayable",
    inputs: [
      { name: "user", type: "address" },
      { name: "alphaWallet", type: "address" },
      { name: "alphaTxHash", type: "bytes32" },
    ],
    outputs: [],
  },
];

async function readJson(file, fallback, dataDir = DATA_DIR) {
  try {
    return JSON.parse(await readFile(path.join(dataDir, file), "utf-8"));
  } catch {
    return fallback;
  }
}

async function writeJson(file, data, dataDir) {
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, file), JSON.stringify(data, null, 2), "utf-8");
}

function simulatePnl(tradeUsd, winRate = 0.68) {
  const win = Math.random() < winRate;
  const move = win ? 0.04 + Math.random() * 0.12 : -(0.02 + Math.random() * 0.06);
  return tradeUsd * move;
}

async function recordRevenue(feeUsd, dataDir) {
  const stats = await readJson("revenue.json", {
    totalFeesUsd: 0,
    totalSubscriptionUsd: 0,
    executionCount: 0,
    lastUpdated: new Date().toISOString(),
  }, dataDir);
  stats.totalFeesUsd += feeUsd;
  stats.executionCount += 1;
  stats.lastUpdated = new Date().toISOString();
  await writeJson("revenue.json", stats, dataDir);
}

export async function processQueueItem(
  entry, mirrors, routerAddress, walletClient, publicClient, dataDir = DATA_DIR,
) {
  const alpha = entry.alphaWallet.toLowerCase();
  const matches = mirrors.filter(
    (m) =>
      m.status === "active" &&
      m.alphaWallet.toLowerCase() === alpha &&
      m.allowedChains.includes(entry.chain),
  );

  if (matches.length === 0) {
    console.log(`[skip] ${entry.id} — no active mirrors for ${alpha} on ${entry.chain}`);
    return 0;
  }

  let processed = 0;
  let queueStatus = "simulated";
  const executions = await readJson("mirror-executions.json", [], dataDir);
  const queue = await readJson("mirror-queue.json", [], dataDir);

  for (const mirror of matches) {
    const tradeUsd = Math.min(
      mirror.perTradeCapUsd,
      mirror.perTradeCapUsd * (mirror.userRatioPct / 100) * entry.newTransfers,
    );
    const pnlUsd = simulatePnl(tradeUsd);
    const platformFeeUsd =
      mirror.mode === "live" ? (tradeUsd * PLATFORM_FEE_BPS) / 10_000 : 0;

    const exec = {
      id: `ex-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      mirrorId: mirror.id,
      userAddress: mirror.userAddress,
      alphaWallet: mirror.alphaWallet,
      chain: entry.chain,
      mode: mirror.mode,
      queueId: entry.id,
      tradeUsd: Math.round(tradeUsd * 100) / 100,
      pnlUsd: Math.round(pnlUsd * 100) / 100,
      platformFeeUsd: Math.round(platformFeeUsd * 100) / 100,
      timestamp: new Date().toISOString(),
      status: "simulated",
    };

    if (mirror.mode === "live" && routerAddress && walletClient && publicClient) {
      try {
        const alphaTxHash = resolveAlphaTxHash(entry);
        const hash = await walletClient.writeContract({
          address: routerAddress,
          abi: mirrorRouterAbi,
          functionName: "executeMirror",
          args: [
            getAddress(mirror.userAddress.toLowerCase()),
            getAddress(mirror.alphaWallet.toLowerCase()),
            alphaTxHash,
          ],
        });
        const receipt = await publicClient.waitForTransactionReceipt({ hash });
        if (receipt.status === "reverted") throw new Error("Transaction reverted");
        exec.status = "executed";
      } catch (err) {
        exec.status = "failed";
        console.error(`[error] live execute ${mirror.id}: ${err.message ?? err}`);
      }
    }

    if (exec.status === "failed") queueStatus = "failed";
    if (exec.status === "executed" && queueStatus !== "failed") queueStatus = "executed";
    executions.push(exec);
    if (platformFeeUsd > 0) await recordRevenue(platformFeeUsd, dataDir);

    console.log(
      `[EXEC] ${exec.status} ${mirror.mode} ${entry.chain} user=${mirror.userAddress.slice(0, 8)}... trade=$${exec.tradeUsd} pnl=$${exec.pnlUsd} fee=$${exec.platformFeeUsd}`,
    );
    processed++;
  }

  const qIdx = queue.findIndex((q) => q.id === entry.id);
  if (qIdx >= 0) queue[qIdx].status = queueStatus;

  await writeJson("mirror-executions.json", executions.slice(-500), dataDir);
  await writeJson("mirror-queue.json", queue, dataDir);
  return processed;
}

async function tick() {
  const started = Date.now();
  const pending = (await readJson("mirror-queue.json", [])).filter(
    (e) => e.status === "queued",
  );
  if (pending.length === 0) {
    console.log(`[tick] ${Date.now() - started}ms · queue=0`);
    return;
  }

  const mirrors = await eligibleMirrors(
    await readJson("mirrors.json", []),
    () => readJson("subscriptions.json", []),
    keeperVerifier(process.env.STRIPE_SECRET_KEY, {
      read: key => readJson(key, null),
      write: (key, entry) => writeJson(key, entry, DATA_DIR),
    }),
  );
  const routerAddress = process.env.NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS;
  let walletClient;
  let publicClient;

  const pk = process.env.MIRROR_KEEPER_PRIVATE_KEY;
  const mainnet = process.env.NETWORK_MODE === "mainnet";
  const rpc =
    process.env.RPC_URL_EXECUTION ??
    (mainnet ? "https://mainnet.base.org" : "https://sepolia.base.org");
  const execChain = mainnet ? base : baseSepolia;
  if (pk && routerAddress) {
    const account = privateKeyToAccount(pk.startsWith("0x") ? pk : `0x${pk}`);
    const transport = fallback([http(rpc, { timeout: 8_000 })]);
    walletClient = createWalletClient({ account, chain: execChain, transport });
    publicClient = createPublicClient({ chain: execChain, transport });
  }

  let total = 0;
  for (const entry of pending) {
    total += await processQueueItem(entry, mirrors, routerAddress, walletClient, publicClient);
  }

  console.log(`[tick] ${Date.now() - started}ms · queued=${pending.length} · processed=${total}`);
}

export async function startKeeper({ once = false } = {}) {
  loadEnvLocal();
  const pollMs = Number(process.env.POLL_MS ?? 5_000);
  console.log(once ? "Keeper started · single tick" : `Keeper started · poll=${pollMs}ms`);
  const revenue = await readJson("revenue.json", null);
  if (revenue) {
    console.log(
      `Revenue: fees=$${revenue.totalFeesUsd.toFixed(2)} subs=$${revenue.totalSubscriptionUsd.toFixed(2)}`,
    );
  }

  await tick();
  if (!once) setInterval(tick, pollMs);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startKeeper();
}

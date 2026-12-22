import { z } from "zod";

var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// cloudflare-lowest-cost-keeper.js
var FREE_BSC_RPCS = [
  "https://bsc-dataseed.bnbchain.org",
  "https://bsc-dataseed.nariox.org",
  "https://bsc-rpc.publicnode.com",
  "https://bsc.publicnode.com",
  "https://bsc-mainnet.public.blastapi.io",
  "https://rpc.ankr.com/bsc",
  "https://bsc-dataseed-public.bnbchain.org",
  "https://bsc.nodereal.io"
];
var PANCAKE_V2_ROUTER = "0x10ed43c718714eb63d5aa57b78b54704e256024e";
var SWAP_TOPIC = "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822";
var TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
async function jsonRpc(url, method, params = []) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
      "User-Agent": "alphamirror-keeper/1.0"
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  if (!res.ok) throw new Error("BSC RPC request failed");
  const json = await res.json();
  if (json.error || json.result == null) throw new Error("BSC RPC error");
  return json.result;
}
__name(jsonRpc, "jsonRpc");
function createBscRequest() {
  // Share one forward-only provider list across the head, log and receipt reads.
  let index = 0;
  return async (method, params, valid) => {
    while (index < FREE_BSC_RPCS.length) {
      const rpc = FREE_BSC_RPCS[index];
      try {
        const result = await jsonRpc(rpc, method, params);
        if (valid(result)) return result;
      } catch {
        // Retry this same read on the next provider.
      }
      console.warn(`BSC RPC failed: ${rpc} (${method})`);
      index++;
    }
    throw new Error("No working free BSC RPC");
  };
}
__name(createBscRequest, "createBscRequest");
const HELIUS_STANDARD_RPC_URL = "https://mainnet.helius-rpc.com";
const HELIUS_Z2_RPC_URL = "https://mainnet.global.z2.helius-rpc.com";
const HELIUS_SENDER_URL = "https://beta.helius-rpc.com/fast";
const HELIUS_API_BASE = "https://api.helius.xyz";
const JUPITER_QUOTE_API = "https://lite-api.jup.ag/swap/v1/quote";
const JUPITER_SWAP_API = "https://lite-api.jup.ag/swap/v1/swap";
const DFLOW_ORDER_API = "https://dev-quote-api.dflow.net/order";
const JUPITER_V6_PROGRAM = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const MIN_PRIORITY_MICRO_LAMPORTS = 1_000;
const MAX_PRIORITY_MICRO_LAMPORTS = 2_000_000;
const DEFAULT_PRIORITY_MICRO_LAMPORTS = 50_000;

const allowedMethods = new Set([
  "getLatestBlockhash", "getRecentBlockhash", "sendTransaction", "getSignatureStatuses",
  "getTransaction", "getAccountInfo", "getBalance", "getTokenAccountBalance",
  "getFeeForMessage", "simulateTransaction", "getBlockHeight", "isBlockhashValid", "getSlot",
  "getPriorityFeeEstimate"
]);

function getHeliusRpcEndpoints(env) {
  const preferZ2 = env?.HELIUS_PREFER_Z2 === "true";
  const primary = preferZ2 ? HELIUS_Z2_RPC_URL : HELIUS_STANDARD_RPC_URL;
  const secondary = preferZ2 ? HELIUS_STANDARD_RPC_URL : HELIUS_Z2_RPC_URL;
  if (env?.HELIUS_ENABLE_Z2_FALLBACK === "true" || preferZ2) {
    return [primary, secondary];
  }
  return [primary];
}

function leaksHeliusSecret(text, rawKey, encodedKey) {
  return (
    text.includes(rawKey) ||
    text.includes(encodedKey) ||
    text.includes("mainnet.helius-rpc.com") ||
    text.includes("mainnet.global.z2.helius-rpc.com") ||
    text.includes("beta.helius-rpc.com")
  );
}

function allowedOrigin(origin) {
  if (origin === null) return true;
  try {
    const url = new URL(origin);
    return url.origin === origin && ["alphamirror.trade", "www.alphamirror.trade"].includes(url.host);
  } catch {
    return false;
  }
}

async function proxySolana(request, env) {
  if (request.method !== "POST") return new Response("POST required", { status: 405 });
  if (!allowedOrigin(request.headers.get("Origin"))) return new Response("Forbidden", { status: 403 });
  if (!env.HELIUS_API_KEY) return new Response("Unavailable", { status: 503 });

  const limit = 64 * 1024;
  const tooLarge = () => new Response("Payload too large", { status: 413 });
  if (Number(request.headers.get("Content-Length")) > limit) return tooLarge();
  let payload;
  try {
    const reader = request.body.getReader();
    const buffer = new Uint8Array(limit);
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > limit) {
        reader.cancel().catch(() => {});
        return tooLarge();
      }
      buffer.set(value, size);
      size += value.length;
    }
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)));
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  const calls = Array.isArray(payload) ? payload : [payload];
  if (!calls.length || !calls.every(call => allowedMethods.has(call?.method))) {
    return new Response("Forbidden", { status: 403 });
  }

  const failure = () => new Response("RPC unavailable", { status: 502 });
  const key = encodeURIComponent(env.HELIUS_API_KEY);
  const endpoints = getHeliusRpcEndpoints(env);
  const serialized = JSON.stringify(payload);
  for (const base of endpoints) {
    try {
      const upstream = await fetch(base + "/?api-key=" + key, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: serialized
      });
      if (!upstream.ok) continue;
      const body = await upstream.text();
      const rpc = JSON.parse(body);
      // Inspect decoded strings too, but preserve large integers in the original JSON.
      let leaked = false;
      for (const text of [body, JSON.stringify(rpc)]) {
        if (leaksHeliusSecret(text, env.HELIUS_API_KEY, key)) {
          leaked = true;
          break;
        }
      }
      if (leaked) continue;
      return new Response(body, { headers: { "Content-Type": "application/json" } });
    } catch {
      // Try fallback endpoint if configured.
    }
  }
  return failure();
}

const encoder = new TextEncoder();

function decodeBase64Url(value) {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  if (btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== value) {
    throw new Error("Invalid base64url");
  }
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

// Standalone Worker counterpart of lib/wallet-auth.ts. Times are Unix seconds.
async function walletSession(request, secret) {
  const bearer = request.headers.get("Authorization")?.match(/^Bearer\s+(\S+)$/i);
  const token = bearer?.[1] ?? request.headers.get("Cookie")?.match(/(?:^|;\s*)am_session=([^;]+)/)?.[1];
  if (!token || token.length > 1024) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || parts[1].length !== 43) return null;
  try {
    const key = await crypto.subtle.importKey("raw", encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    if (!await crypto.subtle.verify("HMAC", key, decodeBase64Url(parts[1]), encoder.encode(parts[0]))) return null;
    const { sub, chain, iat, exp } = JSON.parse(new TextDecoder().decode(decodeBase64Url(parts[0])));
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || iat > now || exp <= now || exp - iat !== 86400 ||
        typeof sub !== "string" || !sub || !["evm", "solana"].includes(chain)) return null;
    return { sub, chain };
  } catch {
    return null;
  }
}

function matchesUser(session, userId) {
  return session.chain === "evm" && /^0x[0-9a-f]{40}$/i.test(session.sub)
    ? typeof userId === "string" && userId.toLowerCase() === session.sub.toLowerCase()
    : userId === session.sub;
}

async function warmLeaderboard() {
  for (const window of ["30d", "90d", "180d"]) {
    try {
      const response = await fetch(`https://alphamirror.trade/api/leaderboard?window=${window}&refresh=1`, {
        redirect: "manual",
        signal: AbortSignal.timeout(25_000)
      });
      await response.body?.cancel();
      console.log("[Leaderboard]", window, response.status);
    } catch {
      console.log("[Leaderboard]", window, "failed");
    }
  }
}

const eventObject = z.custom(value => value !== null && typeof value === "object" && !Array.isArray(value));
const webhookBody = z.union([eventObject, z.array(eventObject)]);
const completionBody = z.object({
  pendingId: z.number().int().positive().optional(),
  alpha: z.string().trim().min(1),
  userId: z.string().optional(),
  jupiterTx: z.string().nullish(),
  txHash: z.string().nullish()
});

const WSOL_MINT = "So11111111111111111111111111111111111111112";
const DEFAULT_HELIUS_WEBHOOK_ID = "971e2e77-8061-40a2-8042-458bdef630fd";
const DEFAULT_HELIUS_WEBHOOK_URL = "https://alphamirror.trade/solana-webhook";
const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DEFAULT_SOLANA_CAPS = { perTrade: 100, dailyMax: 500, slippageBps: 100 };

const solanaAddressSchema = z.string().trim().regex(SOLANA_ADDRESS_RE, "Invalid Solana address");
const positiveCapValue = z.union([
  z.number().finite().positive(),
  z.string().trim().regex(/^\d+(?:\.\d+)?$/).refine(v => Number(v) > 0, "Must be positive")
]);
const solanaCapsSchema = z.object({
  perTrade: positiveCapValue.optional(),
  dailyMax: positiveCapValue.optional(),
  slippageBps: z.number().int().min(1).max(5000).optional()
}).strict();

const createSolanaMirrorBody = z.object({
  alphaWallet: solanaAddressSchema,
  caps: solanaCapsSchema.optional(),
  active: z.boolean().optional()
});

const updateSolanaMirrorBody = z.object({
  id: z.number().int().positive().optional(),
  alphaWallet: solanaAddressSchema.optional(),
  caps: solanaCapsSchema.optional(),
  active: z.boolean().optional()
}).refine(v => v.id !== undefined || v.alphaWallet !== undefined, "Missing id or alphaWallet")
  .refine(v => v.caps !== undefined || v.active !== undefined, "Missing caps or active");

function parseCaps(raw) {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    // Gracefully handle legacy malformed caps like "{perTrade:100}".
    try {
      const quoted = raw.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/g, '$1"$2"$3');
      const parsed = JSON.parse(quoted);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
}
__name(parseCaps, "parseCaps");

function normalizeSolanaCaps(input, existing = {}) {
  const merged = {
    ...DEFAULT_SOLANA_CAPS,
    ...existing,
    ...(input || {})
  };
  const checked = solanaCapsSchema.safeParse({
    perTrade: merged.perTrade,
    dailyMax: merged.dailyMax,
    slippageBps: merged.slippageBps
  });
  return checked.success ? checked.data : { ...DEFAULT_SOLANA_CAPS };
}
__name(normalizeSolanaCaps, "normalizeSolanaCaps");

function formatSolanaMirrorRow(r) {
  return {
    id: r.id,
    userId: r.user_id,
    alphaWallet: r.alpha_wallet,
    chain: r.chain,
    active: Boolean(r.active),
    caps: parseCaps(r.caps),
    createdAt: r.created_at
  };
}
__name(formatSolanaMirrorRow, "formatSolanaMirrorRow");

function buildHeliusWebhookPayload(accountAddresses, existing = {}, env = {}) {
  const uniqueValid = Array.from(new Set(
    (accountAddresses || [])
      .map(a => (typeof a === "string" ? a.trim() : ""))
      .filter(a => SOLANA_ADDRESS_RE.test(a))
  )).sort();
  const payload = {
    webhookURL: existing?.webhookURL || DEFAULT_HELIUS_WEBHOOK_URL,
    transactionTypes: Array.isArray(existing?.transactionTypes) && existing.transactionTypes.length
      ? existing.transactionTypes
      : ["SWAP"],
    accountAddresses: uniqueValid,
    webhookType: existing?.webhookType || "enhanced"
  };
  const authHeader = existing?.authHeader || env?.HELIUS_WEBHOOK_AUTH;
  if (authHeader) payload.authHeader = authHeader;
  return payload;
}
__name(buildHeliusWebhookPayload, "buildHeliusWebhookPayload");

async function syncHeliusWebhook(env) {
  const res = await env.DB.prepare(
    "SELECT DISTINCT alpha_wallet FROM user_mirrors WHERE chain = 'solana' AND active = 1 ORDER BY alpha_wallet ASC"
  ).all();
  const addresses = (res.results || []).map(r => r.alpha_wallet);
  const webhookId = env.HELIUS_WEBHOOK_ID || DEFAULT_HELIUS_WEBHOOK_ID;

  if (!env.HELIUS_API_KEY) {
    return {
      synced: false,
      skipped: true,
      webhookId,
      accountCount: addresses.filter(a => SOLANA_ADDRESS_RE.test(String(a || "").trim())).length,
      reason: "HELIUS_API_KEY not configured"
    };
  }

  const key = encodeURIComponent(env.HELIUS_API_KEY);
  const endpoint = `https://api.helius.xyz/v0/webhooks/${encodeURIComponent(webhookId)}?api-key=${key}`;

  let existing = {};
  try {
    const getRes = await fetch(endpoint, { method: "GET", redirect: "manual" });
    if (getRes.ok) {
      const json = await getRes.json().catch(() => null);
      if (json && typeof json === "object") existing = json;
    }
  } catch {
    // Proceed with safe defaults if GET fails.
  }

  const payload = buildHeliusWebhookPayload(addresses, existing, env);

  try {
    const putRes = await fetch(endpoint, {
      method: "PUT",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!putRes.ok) {
      return {
        synced: false,
        webhookId,
        accountCount: payload.accountAddresses.length,
        status: putRes.status
      };
    }
    return {
      synced: true,
      webhookId,
      accountCount: payload.accountAddresses.length
    };
  } catch {
    return {
      synced: false,
      webhookId,
      accountCount: payload.accountAddresses.length,
      error: "Helius webhook sync request failed"
    };
  }
}
__name(syncHeliusWebhook, "syncHeliusWebhook");

function safeTimingEqual(a, b) {
  const bufA = encoder.encode(a || "");
  const bufB = encoder.encode(b || "");
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.subtle.timingSafeEqual(bufA, bufB);
}
__name(safeTimingEqual, "safeTimingEqual");

async function verifyOpsAuth(request, env) {
  const opsSecret = request.headers.get("x-ops-secret") || "";
  if (env.OPS_ADMIN_SECRET && opsSecret && safeTimingEqual(env.OPS_ADMIN_SECRET, opsSecret)) {
    return true;
  }
  const tsHeader = request.headers.get("x-ops-internal-ts") || "";
  const sigHeader = request.headers.get("x-ops-internal-sig") || "";
  if (!env.SESSION_SECRET || !/^\d{10}$/.test(tsHeader) || !sigHeader) return false;
  const ts = Number(tsHeader);
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > 60) return false;
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(env.SESSION_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      "HMAC",
      key,
      decodeBase64Url(sigHeader),
      encoder.encode(`helius-sync:${tsHeader}`)
    );
  } catch {
    return false;
  }
}
__name(verifyOpsAuth, "verifyOpsAuth");


function clampPriorityMicroLamports(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_PRIORITY_MICRO_LAMPORTS;
  return Math.max(MIN_PRIORITY_MICRO_LAMPORTS, Math.min(MAX_PRIORITY_MICRO_LAMPORTS, Math.round(num)));
}

async function callHeliusRpc(env, method, params) {
  const key = encodeURIComponent(env.HELIUS_API_KEY);
  const endpoints = getHeliusRpcEndpoints(env);
  let lastError = "Helius RPC unavailable";
  for (const base of endpoints) {
    try {
      const res = await fetch(base + "/?api-key=" + key, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "am-1", method, params }),
        signal: AbortSignal.timeout(8_000)
      });
      if (!res.ok) {
        lastError = "HTTP " + res.status;
        continue;
      }
      const data = await res.json();
      return { data, route: base === HELIUS_Z2_RPC_URL ? "helius-z2" : "helius-rpc" };
    } catch (err) {
      lastError = err instanceof Error ? err.message : "Network error";
    }
  }
  throw new Error(lastError);
}

async function estimateHeliusPriorityFee(env, { accountKeys, priorityLevel = "medium" } = {}) {
  const fallbackLevels = {
    low: 10_000,
    medium: DEFAULT_PRIORITY_MICRO_LAMPORTS,
    high: 150_000,
    veryHigh: 500_000
  };
  if (!env?.HELIUS_API_KEY) {
    const pick = fallbackLevels[priorityLevel] || DEFAULT_PRIORITY_MICRO_LAMPORTS;
    return {
      recommendedMicroLamports: pick,
      maxLamports: Math.min(2_000_000, Math.max(10_000, Math.round(pick * 0.4))),
      levels: fallbackLevels,
      priorityLevel,
      capped: false,
      fallback: true
    };
  }
  const keys = Array.isArray(accountKeys) && accountKeys.length
    ? accountKeys.filter(k => typeof k === "string" && solanaAddressSchema.safeParse(k).success).slice(0, 12)
    : [JUPITER_V6_PROGRAM];
  try {
    const { data } = await callHeliusRpc(env, "getPriorityFeeEstimate", [{
      accountKeys: keys.length ? keys : [JUPITER_V6_PROGRAM],
      options: { includeAllPriorityFeeLevels: true }
    }]);
    const raw = data?.result?.priorityFeeLevels;
    if (!raw || typeof raw !== "object") throw new Error("No priority fee levels");
    const levels = {
      low: clampPriorityMicroLamports(raw.low || 10_000),
      medium: clampPriorityMicroLamports(raw.medium || DEFAULT_PRIORITY_MICRO_LAMPORTS),
      high: clampPriorityMicroLamports(raw.high || 150_000),
      veryHigh: clampPriorityMicroLamports(raw.veryHigh || 500_000)
    };
    const chosenRaw = Number(raw[priorityLevel] ?? raw.medium ?? DEFAULT_PRIORITY_MICRO_LAMPORTS);
    const chosen = levels[priorityLevel] ?? levels.medium;
    const capped = Number.isFinite(chosenRaw) && chosenRaw > MAX_PRIORITY_MICRO_LAMPORTS;
    // Approximate max lamports for a ~250k-400k CU swap, capped at 0.005 SOL (5_000_000 lamports)
    const maxLamports = Math.min(5_000_000, Math.max(25_000, Math.round((chosen * 400_000) / 1_000_000)));
    return {
      recommendedMicroLamports: chosen,
      maxLamports,
      levels,
      priorityLevel,
      capped,
      fallback: false
    };
  } catch {
    const pick = fallbackLevels[priorityLevel] || DEFAULT_PRIORITY_MICRO_LAMPORTS;
    return {
      recommendedMicroLamports: pick,
      maxLamports: Math.min(2_000_000, Math.max(25_000, Math.round((pick * 400_000) / 1_000_000))),
      levels: fallbackLevels,
      priorityLevel,
      capped: false,
      fallback: true
    };
  }
}

async function handleSolanaPriorityFee(request, env) {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response("GET or POST required", { status: 405 });
  }
  if (!allowedOrigin(request.headers.get("Origin"))) {
    return new Response("Forbidden", { status: 403 });
  }
  if (!env.HELIUS_API_KEY) {
    return Response.json({ error: "Solana RPC unavailable" }, { status: 503 });
  }
  let accountKeys = [];
  let priorityLevel = "medium";
  if (request.method === "GET") {
    const url = new URL(request.url);
    const level = url.searchParams.get("level");
    if (level && ["low", "medium", "high", "veryHigh"].includes(level)) priorityLevel = level;
    const accountsParam = url.searchParams.get("accounts");
    if (accountsParam) accountKeys = accountsParam.split(",").map(s => s.trim()).filter(Boolean);
  } else {
    const body = await request.json().catch(() => ({}));
    if (body && typeof body === "object") {
      if (["low", "medium", "high", "veryHigh"].includes(body.priorityLevel)) {
        priorityLevel = body.priorityLevel;
      }
      if (Array.isArray(body.accountKeys)) accountKeys = body.accountKeys;
    }
  }
  const estimate = await estimateHeliusPriorityFee(env, { accountKeys, priorityLevel });
  return Response.json(estimate, {
    headers: { "Cache-Control": "public, max-age=5" }
  });
}

function summarizeEnhancedSwap(ev, walletAddress) {
  const parsed = parseSolana(ev);
  return {
    signature: typeof ev?.signature === "string" ? ev.signature : "",
    timestamp: Number(ev?.timestamp) || 0,
    source: typeof ev?.source === "string" ? ev.source : "SOLANA",
    description: typeof ev?.description === "string" ? ev.description.slice(0, 180) : "",
    wallet: parsed?.wallet || walletAddress,
    tokenIn: parsed?.tokenIn || null,
    amountIn: parsed?.amountIn || null,
    tokenOut: parsed?.tokenOut || null,
    amountOut: parsed?.amountOut || null
  };
}

async function fetchWalletBalances(address, env) {
  const key = encodeURIComponent(env.HELIUS_API_KEY);
  // Primary: Helius Wallet API v1 balances (includes SOL + SPL tokens + USD values)
  try {
    const res = await fetch(
      HELIUS_API_BASE + "/v1/wallet/" + encodeURIComponent(address) + "/balances?api-key=" + key + "&limit=20",
      {
        headers: { "Accept": "application/json", "User-Agent": "alphamirror/1.0" },
        signal: AbortSignal.timeout(6_500)
      }
    );
    if (res.ok) {
      const data = await res.json();
      const rawBalances = Array.isArray(data?.balances) ? data.balances : [];
      let solBalance = 0;
      let solUsdValue = null;
      const tokens = [];
      let totalUsdValue = 0;
      let hasUsd = false;
      for (const b of rawBalances) {
        const mint = String(b?.mint || "");
        const balance = Number(b?.balance) || 0;
        const usd = typeof b?.usdValue === "number" && Number.isFinite(b.usdValue) ? b.usdValue : null;
        if (usd !== null) {
          totalUsdValue += usd;
          hasUsd = true;
        }
        if (mint === "So11111111111111111111111111111111111111111" || mint === "So11111111111111111111111111111111111111112" || b?.symbol === "SOL") {
          solBalance += balance;
          if (usd !== null) solUsdValue = (solUsdValue || 0) + usd;
        } else if (balance > 0) {
          tokens.push({
            mint,
            symbol: typeof b?.symbol === "string" && b.symbol ? b.symbol : mint.slice(0, 4) + "…" + mint.slice(-4),
            name: typeof b?.name === "string" ? b.name : "",
            balance,
            decimals: Number(b?.decimals) || 0,
            usdValue: usd,
            pricePerToken: typeof b?.pricePerToken === "number" && Number.isFinite(b.pricePerToken) ? b.pricePerToken : null
          });
        }
      }
      tokens.sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1) || b.balance - a.balance);
      return {
        solBalance,
        solUsdValue,
        totalUsdValue: hasUsd ? totalUsdValue : null,
        tokens: tokens.slice(0, 12),
        source: "wallet-api"
      };
    }
  } catch {
    // Fall back to Helius DAS getAssetsByOwner
  }

  // Fallback: Helius DAS getAssetsByOwner
  const { data } = await callHeliusRpc(env, "getAssetsByOwner", {
    ownerAddress: address,
    page: 1,
    limit: 25,
    displayOptions: { showFungible: true, showNativeBalance: true }
  });
  const result = data?.result || {};
  const native = result.nativeBalance || {};
  const lamports = Number(native.lamports) || 0;
  const solBalance = lamports / 1e9;
  const solUsdValue = typeof native.total_price === "number" ? native.total_price : null;
  let totalUsdValue = solUsdValue ?? 0;
  let hasUsd = solUsdValue !== null;
  const tokens = [];
  for (const item of Array.isArray(result.items) ? result.items : []) {
    const info = item?.token_info;
    if (!info) continue;
    const decimals = Number(info.decimals) || 0;
    const rawAmt = Number(info.balance) || 0;
    const balance = decimals > 0 ? rawAmt / Math.pow(10, decimals) : rawAmt;
    if (balance <= 0) continue;
    const usd = typeof info.price_info?.total_price === "number" ? info.price_info.total_price : null;
    if (usd !== null) {
      totalUsdValue += usd;
      hasUsd = true;
    }
    const mint = String(item?.id || "");
    const meta = item?.content?.metadata || {};
    tokens.push({
      mint,
      symbol: info.symbol || meta.symbol || (mint ? mint.slice(0, 4) + "…" + mint.slice(-4) : "SPL"),
      name: meta.name || "",
      balance,
      decimals,
      usdValue: usd,
      pricePerToken: typeof info.price_info?.price_per_token === "number" ? info.price_info.price_per_token : null
    });
  }
  tokens.sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1) || b.balance - a.balance);
  return {
    solBalance,
    solUsdValue,
    totalUsdValue: hasUsd ? totalUsdValue : null,
    tokens: tokens.slice(0, 12),
    source: "das"
  };
}

async function fetchRecentSwaps(address, env) {
  const key = encodeURIComponent(env.HELIUS_API_KEY);
  try {
    const res = await fetch(
      HELIUS_API_BASE + "/v0/addresses/" + encodeURIComponent(address) + "/transactions?api-key=" + key + "&type=SWAP&limit=10",
      {
        headers: { "Accept": "application/json", "User-Agent": "alphamirror/1.0" },
        signal: AbortSignal.timeout(6_000)
      }
    );
    if (!res.ok) return { swaps: [], unavailable: true };
    const list = await res.json();
    if (!Array.isArray(list)) return { swaps: [], unavailable: false };
    return {
      swaps: list.slice(0, 10).map(ev => summarizeEnhancedSwap(ev, address)).filter(s => s.signature),
      unavailable: false
    };
  } catch {
    return { swaps: [], unavailable: true };
  }
}

async function handleSolanaWallet(request, env) {
  if (request.method !== "GET") return new Response("GET required", { status: 405 });
  if (!allowedOrigin(request.headers.get("Origin"))) return new Response("Forbidden", { status: 403 });
  if (!env.HELIUS_API_KEY) return Response.json({ error: "Helius API key unavailable" }, { status: 503 });

  const url = new URL(request.url);
  const address = (url.searchParams.get("address") || "").trim();
  if (!solanaAddressSchema.safeParse(address).success) {
    return Response.json({ error: "Invalid Solana address (expected base58 public key)." }, { status: 400 });
  }

  try {
    const [balances, swapRes] = await Promise.all([
      fetchWalletBalances(address, env),
      fetchRecentSwaps(address, env)
    ]);
    return Response.json({
      address,
      solBalance: balances.solBalance,
      solUsdValue: balances.solUsdValue,
      totalUsdValue: balances.totalUsdValue,
      tokens: balances.tokens,
      recentSwaps: swapRes.swaps,
      source: balances.source,
      swapsUnavailable: swapRes.unavailable
    }, {
      headers: { "Cache-Control": "public, max-age=15" }
    });
  } catch {
    return Response.json({ error: "Failed to read Solana wallet via Helius" }, { status: 502 });
  }
}

const solanaSwapSchema = z.object({
  inputMint: solanaAddressSchema,
  outputMint: solanaAddressSchema,
  amount: z.union([z.string().regex(/^[1-9]\d*$/), z.number().int().positive()]).transform(String),
  slippageBps: z.number().int().min(1).max(5000).optional().default(100),
  userPublicKey: solanaAddressSchema.optional(),
  provider: z.enum(["auto", "jupiter", "dflow"]).optional().default("auto"),
  priorityLevel: z.enum(["low", "medium", "high", "veryHigh"]).optional().default("medium"),
  action: z.enum(["quote", "build"]).optional().default("build")
}).strict();

async function quoteAndBuildJupiter({ inputMint, outputMint, amount, slippageBps, userPublicKey, action, priorityFee }) {
  const qUrl = new URL(JUPITER_QUOTE_API);
  qUrl.searchParams.set("inputMint", inputMint);
  qUrl.searchParams.set("outputMint", outputMint);
  qUrl.searchParams.set("amount", amount);
  qUrl.searchParams.set("slippageBps", String(slippageBps));

  const qRes = await fetch(qUrl.toString(), {
    headers: { "Accept": "application/json", "User-Agent": "alphamirror/1.0" },
    signal: AbortSignal.timeout(8_000)
  });
  if (!qRes.ok) throw new Error("Jupiter quote failed (" + qRes.status + ")");
  const quoteResponse = await qRes.json();

  const normalizedQuote = {
    inputMint: quoteResponse.inputMint || inputMint,
    outputMint: quoteResponse.outputMint || outputMint,
    inAmount: String(quoteResponse.inAmount || amount),
    outAmount: String(quoteResponse.outAmount || "0"),
    minOutAmount: String(quoteResponse.otherAmountThreshold || quoteResponse.outAmount || "0"),
    priceImpactPct: String(quoteResponse.priceImpactPct ?? "0"),
    slippageBps
  };

  if (action === "quote") {
    return { provider: "jupiter", quote: normalizedQuote, priorityFee };
  }

  const sRes = await fetch(JUPITER_SWAP_API, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({
      quoteResponse,
      userPublicKey,
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: {
        priorityLevelWithMaxLamports: {
          maxLamports: priorityFee.maxLamports,
          priorityLevel: priorityFee.priorityLevel === "low" ? "medium" : priorityFee.priorityLevel
        }
      }
    }),
    signal: AbortSignal.timeout(10_000)
  });
  if (!sRes.ok) throw new Error("Jupiter swap build failed (" + sRes.status + ")");
  const built = await sRes.json();
  const swapTransaction = built.swapTransaction || built.swap_transaction;
  if (typeof swapTransaction !== "string" || !swapTransaction) {
    throw new Error("Jupiter returned no unsigned swap transaction");
  }
  return {
    provider: "jupiter",
    quote: normalizedQuote,
    priorityFee,
    swapTransaction,
    lastValidBlockHeight: Number(built.lastValidBlockHeight) || undefined
  };
}

async function quoteAndBuildDFlow({ inputMint, outputMint, amount, slippageBps, userPublicKey, action, priorityFee }) {
  const url = new URL(DFLOW_ORDER_API);
  url.searchParams.set("inputMint", inputMint);
  url.searchParams.set("outputMint", outputMint);
  url.searchParams.set("amount", amount);
  url.searchParams.set("slippageBps", String(slippageBps));
  if (action !== "quote" && userPublicKey) {
    url.searchParams.set("userPublicKey", userPublicKey);
  }
  const res = await fetch(url.toString(), {
    headers: { "Accept": "application/json", "User-Agent": "alphamirror/1.0" },
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) throw new Error("DFlow order failed (" + res.status + ")");
  const data = await res.json();
  const normalizedQuote = {
    inputMint: data.inputMint || inputMint,
    outputMint: data.outputMint || outputMint,
    inAmount: String(data.inAmount || amount),
    outAmount: String(data.outAmount || "0"),
    minOutAmount: String(data.minOutAmount || data.otherAmountThreshold || data.outAmount || "0"),
    priceImpactPct: String(data.priceImpactPct ?? "0"),
    slippageBps
  };
  if (action === "quote") {
    return { provider: "dflow", quote: normalizedQuote, priorityFee };
  }
  const swapTransaction = data.transaction || data.swapTransaction;
  if (typeof swapTransaction !== "string" || !swapTransaction) {
    throw new Error("DFlow returned no unsigned swap transaction");
  }
  return {
    provider: "dflow",
    quote: normalizedQuote,
    priorityFee,
    swapTransaction,
    lastValidBlockHeight: Number(data.lastValidBlockHeight) || undefined
  };
}

async function handleSolanaSwap(request, env) {
  if (request.method !== "POST") return new Response("POST required", { status: 405 });
  if (!allowedOrigin(request.headers.get("Origin"))) return new Response("Forbidden", { status: 403 });

  const raw = await request.json().catch(() => null);
  const parsed = solanaSwapSchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json({ error: "Invalid Solana swap request." }, { status: 400 });
  }
  const { inputMint, outputMint, amount, slippageBps, userPublicKey, provider, priorityLevel, action } = parsed.data;
  if (inputMint === outputMint) {
    return Response.json({ error: "inputMint and outputMint must differ." }, { status: 400 });
  }
  if (action === "build" && !userPublicKey) {
    return Response.json({ error: "userPublicKey is required to build an unsigned swap transaction." }, { status: 400 });
  }

  const priorityFee = await estimateHeliusPriorityFee(env, {
    accountKeys: [JUPITER_V6_PROGRAM, inputMint, outputMint],
    priorityLevel
  });

  const args = { inputMint, outputMint, amount, slippageBps, userPublicKey, action, priorityFee };
  try {
    if (provider === "dflow") {
      return Response.json(await quoteAndBuildDFlow(args), { headers: { "Cache-Control": "no-store" } });
    }
    if (provider === "jupiter") {
      return Response.json(await quoteAndBuildJupiter(args), { headers: { "Cache-Control": "no-store" } });
    }
    // provider === "auto": try Jupiter first, fall back to DFlow
    try {
      return Response.json(await quoteAndBuildJupiter(args), { headers: { "Cache-Control": "no-store" } });
    } catch {
      const fallbackResult = await quoteAndBuildDFlow(args);
      return Response.json({ ...fallbackResult, fallbackFrom: "jupiter" }, { headers: { "Cache-Control": "no-store" } });
    }
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to prepare Solana swap" },
      { status: 502 }
    );
  }
}

const solanaSendSchema = z.object({
  signedTransaction: z.string().min(32).max(48_000),
  useSender: z.boolean().optional().default(true),
  swqosOnly: z.boolean().optional().default(true),
  mevProtect: z.boolean().optional().default(false)
}).strict();

const solanaSigSchema = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,96}$/);

async function handleSolanaSend(request, env) {
  if (!allowedOrigin(request.headers.get("Origin"))) return new Response("Forbidden", { status: 403 });
  if (!env.HELIUS_API_KEY) return Response.json({ error: "Helius API key unavailable" }, { status: 503 });

  if (request.method === "GET") {
    const url = new URL(request.url);
    const signature = (url.searchParams.get("signature") || "").trim();
    if (!solanaSigSchema.safeParse(signature).success) {
      return Response.json({ error: "Invalid Solana transaction signature." }, { status: 400 });
    }
    try {
      const { data, route } = await callHeliusRpc(env, "getSignatureStatuses", [
        [signature],
        { searchTransactionHistory: true }
      ]);
      const status = data?.result?.value?.[0] || null;
      return Response.json({
        signature,
        confirmationStatus: status?.confirmationStatus || null,
        err: status?.err || null,
        slot: status?.slot || null,
        route
      }, { headers: { "Cache-Control": "no-store" } });
    } catch {
      return Response.json({ error: "Failed to check Solana signature status" }, { status: 502 });
    }
  }

  if (request.method !== "POST") return new Response("GET or POST required", { status: 405 });
  const raw = await request.json().catch(() => null);
  const parsed = solanaSendSchema.safeParse(raw);
  if (!parsed.success) {
    return Response.json({ error: "Invalid signedTransaction payload." }, { status: 400 });
  }

  const { signedTransaction, useSender, swqosOnly, mevProtect } = parsed.data;
  const key = encodeURIComponent(env.HELIUS_API_KEY);
  let senderFallbackReason = null;

  if (useSender) {
    const params = new URLSearchParams();
    params.set("api-key", env.HELIUS_API_KEY);
    if (swqosOnly) params.set("swqos_only", "true");
    if (mevProtect) params.set("mev-protect", "true");
    try {
      const senderRes = await fetch(HELIUS_SENDER_URL + "?" + params.toString(), {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "am-sender-1",
          method: "sendTransaction",
          params: [signedTransaction, { encoding: "base64", skipPreflight: true, maxRetries: 0 }]
        }),
        signal: AbortSignal.timeout(6_000)
      });
      if (senderRes.ok) {
        const body = await senderRes.json();
        if (typeof body?.result === "string" && body.result) {
          return Response.json({
            signature: body.result,
            route: "helius-sender"
          }, { headers: { "Cache-Control": "no-store" } });
        }
        senderFallbackReason = body?.error?.message ? String(body.error.message).slice(0, 120) : "Sender rejected transaction";
      } else {
        senderFallbackReason = "Sender HTTP " + senderRes.status;
      }
    } catch {
      senderFallbackReason = "Sender unreachable";
    }
    if (senderFallbackReason && leaksHeliusSecret(senderFallbackReason, env.HELIUS_API_KEY, key)) {
      senderFallbackReason = "Sender fallback triggered";
    }
  }

  // Fallback to standard Helius RPC (with Z2 fallback when enabled)
  try {
    const { data, route } = await callHeliusRpc(env, "sendTransaction", [
      signedTransaction,
      { encoding: "base64", skipPreflight: true, maxRetries: 2 }
    ]);
    if (typeof data?.result === "string" && data.result) {
      return Response.json({
        signature: data.result,
        route,
        ...(senderFallbackReason ? { senderFallbackReason } : {})
      }, { headers: { "Cache-Control": "no-store" } });
    }
    const rpcErr = data?.error?.message ? String(data.error.message) : "Transaction rejected by Solana RPC";
    const safeErr = leaksHeliusSecret(rpcErr, env.HELIUS_API_KEY, key) ? "Transaction rejected by Solana RPC" : rpcErr;
    return Response.json({ error: safeErr }, { status: 400 });
  } catch {
    return Response.json({ error: "Failed to broadcast Solana transaction" }, { status: 502 });
  }
}

async function handleSolanaMirrors(request, env) {
  if (!["GET", "POST", "PATCH", "DELETE"].includes(request.method)) {
    return new Response("Method not allowed", { status: 405 });
  }
  if (!env.SESSION_SECRET) return new Response("Unavailable", { status: 503 });
  const session = await walletSession(request, env.SESSION_SECRET);
  if (!session) return new Response("Unauthorized", { status: 401 });

  const url = new URL(request.url);
  if (url.searchParams.getAll("userId").some(id => !matchesUser(session, id))) {
    return new Response("Forbidden", { status: 403 });
  }

  if (request.method === "GET") {
    const res = await env.DB.prepare(
      "SELECT id, user_id, alpha_wallet, chain, active, caps, created_at FROM user_mirrors WHERE user_id = ? AND chain = 'solana' ORDER BY created_at DESC, id DESC"
    ).bind(session.sub).all();
    return Response.json(
      { mirrors: (res.results || []).map(formatSolanaMirrorRow) },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  }

  if (request.method === "POST") {
    const raw = await request.json().catch(() => null);
    const parsed = createSolanaMirrorBody.safeParse(raw);
    if (!parsed.success) {
      return Response.json({ error: "Invalid Solana mirror configuration", issues: parsed.error.issues }, { status: 400 });
    }
    const { alphaWallet, caps, active } = parsed.data;
    const activeInt = active === false ? 0 : 1;

    const existingRes = await env.DB.prepare(
      "SELECT id, user_id, alpha_wallet, chain, active, caps, created_at FROM user_mirrors WHERE user_id = ? AND alpha_wallet = ? AND chain = 'solana' LIMIT 1"
    ).bind(session.sub, alphaWallet).all();
    const existing = existingRes.results?.[0];

    const normalizedCaps = normalizeSolanaCaps(caps, existing ? parseCaps(existing.caps) : {});
    const capsJson = JSON.stringify(normalizedCaps);

    let statusCode = 201;
    if (existing) {
      statusCode = 200;
      await env.DB.prepare(
        "UPDATE user_mirrors SET active = ?, caps = ? WHERE id = ? AND user_id = ?"
      ).bind(activeInt, capsJson, existing.id, session.sub).run();
    } else {
      await env.DB.prepare(
        "INSERT INTO user_mirrors (user_id, alpha_wallet, chain, active, caps) VALUES (?, ?, 'solana', ?, ?)"
      ).bind(session.sub, alphaWallet, activeInt, capsJson).run();
    }

    const savedRes = await env.DB.prepare(
      "SELECT id, user_id, alpha_wallet, chain, active, caps, created_at FROM user_mirrors WHERE user_id = ? AND alpha_wallet = ? AND chain = 'solana' ORDER BY id DESC LIMIT 1"
    ).bind(session.sub, alphaWallet).all();
    const mirror = savedRes.results?.[0] ? formatSolanaMirrorRow(savedRes.results[0]) : null;
    const webhookSync = await syncHeliusWebhook(env);
    return Response.json({ mirror, webhookSync }, { status: statusCode, headers: { "Cache-Control": "private, no-store" } });
  }

  if (request.method === "PATCH") {
    const raw = await request.json().catch(() => null);
    const parsed = updateSolanaMirrorBody.safeParse(raw);
    if (!parsed.success) {
      return Response.json({ error: "Invalid update payload", issues: parsed.error.issues }, { status: 400 });
    }
    const { id, alphaWallet, caps, active } = parsed.data;
    const existingRes = id !== undefined
      ? await env.DB.prepare(
          "SELECT id, user_id, alpha_wallet, chain, active, caps, created_at FROM user_mirrors WHERE id = ? AND user_id = ? AND chain = 'solana' LIMIT 1"
        ).bind(id, session.sub).all()
      : await env.DB.prepare(
          "SELECT id, user_id, alpha_wallet, chain, active, caps, created_at FROM user_mirrors WHERE alpha_wallet = ? AND user_id = ? AND chain = 'solana' LIMIT 1"
        ).bind(alphaWallet, session.sub).all();
    const existing = existingRes.results?.[0];
    if (!existing) return Response.json({ error: "Mirror not found" }, { status: 404 });

    const nextActive = active === undefined ? existing.active : (active ? 1 : 0);
    const nextCaps = caps === undefined
      ? normalizeSolanaCaps({}, parseCaps(existing.caps))
      : normalizeSolanaCaps(caps, parseCaps(existing.caps));

    await env.DB.prepare(
      "UPDATE user_mirrors SET active = ?, caps = ? WHERE id = ? AND user_id = ?"
    ).bind(nextActive, JSON.stringify(nextCaps), existing.id, session.sub).run();

    const savedRes = await env.DB.prepare(
      "SELECT id, user_id, alpha_wallet, chain, active, caps, created_at FROM user_mirrors WHERE id = ? AND user_id = ? LIMIT 1"
    ).bind(existing.id, session.sub).all();
    const mirror = savedRes.results?.[0] ? formatSolanaMirrorRow(savedRes.results[0]) : null;
    const webhookSync = await syncHeliusWebhook(env);
    return Response.json({ mirror, webhookSync }, { headers: { "Cache-Control": "private, no-store" } });
  }

  // DELETE
  let idParam = url.searchParams.get("id");
  let alphaParam = url.searchParams.get("alphaWallet");
  if (!idParam && !alphaParam) {
    const body = await request.json().catch(() => null);
    if (body && typeof body === "object") {
      if (body.id !== undefined) idParam = String(body.id);
      if (typeof body.alphaWallet === "string") alphaParam = body.alphaWallet.trim();
    }
  }
  if (!idParam && !alphaParam) {
    return Response.json({ error: "Missing id or alphaWallet" }, { status: 400 });
  }

  let deletedChanges = 0;
  if (idParam) {
    if (!/^\d+$/.test(idParam)) return Response.json({ error: "Invalid id" }, { status: 400 });
    const delRes = await env.DB.prepare(
      "DELETE FROM user_mirrors WHERE id = ? AND user_id = ? AND chain = 'solana'"
    ).bind(Number(idParam), session.sub).run();
    deletedChanges = delRes?.meta?.changes ?? delRes?.changes ?? 0;
  } else {
    if (!SOLANA_ADDRESS_RE.test(alphaParam || "")) return Response.json({ error: "Invalid alphaWallet" }, { status: 400 });
    const delRes = await env.DB.prepare(
      "DELETE FROM user_mirrors WHERE alpha_wallet = ? AND user_id = ? AND chain = 'solana'"
    ).bind(alphaParam, session.sub).run();
    deletedChanges = delRes?.meta?.changes ?? delRes?.changes ?? 0;
  }
  if (deletedChanges === 0) return Response.json({ error: "Mirror not found" }, { status: 404 });

  const webhookSync = await syncHeliusWebhook(env);
  return Response.json({ deleted: true, webhookSync }, { headers: { "Cache-Control": "private, no-store" } });
}
__name(handleSolanaMirrors, "handleSolanaMirrors");

function decimalToBaseUnits(value, decimals) {
  if (value == null) return "0";
  const str = String(value).trim();
  if (!/^\d+(?:\.\d+)?$/.test(str)) return "0";
  if (!Number.isInteger(decimals) || decimals < 0) return str.split(".")[0] || "0";
  const [intPart, fracPart = ""] = str.split(".");
  const padded = (fracPart + "0".repeat(decimals)).slice(0, decimals);
  const combined = (intPart + padded).replace(/^0+/, "");
  return combined || "0";
}
__name(decimalToBaseUnits, "decimalToBaseUnits");

function extractTransferAmount(transfer) {
  if (!transfer || typeof transfer !== "object") return "0";
  if (transfer.rawTokenAmount?.tokenAmount != null && String(transfer.rawTokenAmount.tokenAmount).trim() !== "") {
    return String(transfer.rawTokenAmount.tokenAmount).trim();
  }
  if (transfer.amount != null && String(transfer.amount).trim() !== "") {
    return String(transfer.amount).trim();
  }
  if (transfer.tokenAmount != null) {
    const decimals = transfer.rawTokenAmount?.decimals ?? transfer.decimals;
    return decimalToBaseUnits(transfer.tokenAmount, decimals);
  }
  return "0";
}
__name(extractTransferAmount, "extractTransferAmount");


var cloudflare_lowest_cost_keeper_default = {
  async scheduled(event, env) {
    console.log("[Keeper] Cron tick");
    try {
      await runBscDetection(env);
    } catch (e) {
      console.error("BSC cron error", e);
    }
    await warmLeaderboard();
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/solana-rpc") return proxySolana(request, env);
    if (url.pathname === "/solana-mirrors") return handleSolanaMirrors(request, env);
    if (url.pathname === "/solana-wallet") return handleSolanaWallet(request, env);
    if (url.pathname === "/solana-priority-fee") return handleSolanaPriorityFee(request, env);
    if (url.pathname === "/solana-swap") return handleSolanaSwap(request, env);
    if (url.pathname === "/solana-send") return handleSolanaSend(request, env);
    if (url.pathname === "/ops/helius-sync") {
      if (request.method !== "POST") return new Response("POST required", { status: 405 });
      if (!(await verifyOpsAuth(request, env))) return new Response("Unauthorized", { status: 401 });
      const result = await syncHeliusWebhook(env);
      return Response.json(result, { status: result.synced ? 200 : 502, headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/solana-webhook") {
      if (request.method !== "POST") return new Response("POST required", { status: 405 });
      const expected = encoder.encode(env.HELIUS_WEBHOOK_AUTH || "");
      const supplied = encoder.encode(request.headers.get("Authorization") || "");
      if (!expected.length || expected.length !== supplied.length || !crypto.subtle.timingSafeEqual(expected, supplied)) {
        return new Response("Unauthorized", { status: 401 });
      }
      return handleSolanaWebhook(request, env);
    }
    const pending = url.pathname === "/pending-mirrors" || url.pathname === "/pending-bsc";
    const solana = url.pathname === "/record-solana-mirror";
    if (pending || solana || url.pathname === "/mark-bsc-mirror-done") {
      const method = pending ? "GET" : "POST";
      if (request.method !== method) return new Response(method + " required", { status: 405 });
      if (!env.SESSION_SECRET) return new Response("Unavailable", { status: 503 });
      const session = await walletSession(request, env.SESSION_SECRET);
      if (!session) return new Response("Unauthorized", { status: 401 });
      if (pending) {
        if (url.searchParams.getAll("userId").some(id => !matchesUser(session, id))) {
          return new Response("Forbidden", { status: 403 });
        }
        if (url.pathname === "/pending-mirrors") return getUnifiedPendingMirrors(session.sub, env);
        const res = await env.DB.prepare(`SELECT *, 'bsc' as chain FROM pending_bsc_mirrors WHERE user_id=? AND status='pending' ORDER BY detected_at DESC LIMIT 5`).bind(session.sub).all();
        return Response.json({ pending: res.results || [] }, { headers: { "Cache-Control": "private, no-store" } });
      }
      const data = await request.json().catch(() => null);
      if (typeof data?.userId === "string" && !matchesUser(session, data.userId)) {
        return new Response("Forbidden", { status: 403 });
      }
      if (!completionBody.safeParse(data).success) {
        return new Response("Invalid request", { status: 400 });
      }
      const table = solana ? "pending_solana_mirrors" : "pending_bsc_mirrors";
      const tx = solana ? data.jupiterTx : data.txHash;
      try {
        if (solana && Number.isInteger(data.pendingId) && data.pendingId > 0) {
          await env.DB.prepare(`UPDATE ${table} SET status = 'done', executed_tx = ? WHERE id = ? AND user_id = ?`).bind(tx || "", data.pendingId, session.sub).run();
        } else {
          await env.DB.prepare(`UPDATE ${table} SET status = 'done', executed_tx = ? WHERE user_id = ? AND alpha_wallet = ?`).bind(tx || "", session.sub, data.alpha).run();
        }
      } catch {
        return new Response("Mirror update failed", { status: 500 });
      }
      return new Response("ok");
    }
    if (url.pathname === "/health" || url.pathname.endsWith("/health")) {
      return Response.json({
        status: "ok",
        cost: "zero",
        solanaBoost: !!env.HELIUS_API_KEY
      });
    }
    return new Response("AlphaMirror Lowest-Cost Keeper");
  }
};
async function runBscDetection(env) {
  const alphas = await getTrackedBscAlphas(env);
  if (!alphas.length) return;
  const request = createBscRequest();
  const latest = Number(await request("eth_blockNumber", [], block =>
    typeof block === "string" && /^0x[0-9a-f]+$/i.test(block) && Number.isSafeInteger(Number(block))));
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS bsc_scan_state (
    id INTEGER PRIMARY KEY CHECK (id = 1), last_block INTEGER NOT NULL, updated_at INTEGER
  )`).run();
  const state = await env.DB.prepare("SELECT last_block FROM bsc_scan_state WHERE id = 1").all();
  const last = state.results[0]?.last_block;
  const from = last == null ? Math.max(0, latest - 400) : last + 1;
  if (from > latest) return;
  let end = Math.min(latest, from + 1999);

  // One topic OR filter gives all alphas the same block boundary.
  const byTopic = new Map();
  for (const alpha of alphas) {
    const topic = "0x" + alpha.address.slice(2).toLowerCase().padStart(64, "0");
    if (!byTopic.has(topic)) byTopic.set(topic, []);
    byTopic.get(topic).push(alpha);
  }
  const logs = await request("eth_getLogs", [{
    address: PANCAKE_V2_ROUTER,
    fromBlock: "0x" + from.toString(16),
    toBlock: "0x" + end.toString(16),
    topics: [SWAP_TOPIC, null, [...byTopic.keys()]]
  }], Array.isArray);
  // Reserve receipt slots before writing anything from an incomplete block.
  logs.sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber));
  const receipts = new Map();
  for (const log of logs) {
    const block = Number(log.blockNumber);
    if (!Number.isSafeInteger(block) || block < from || block > end || !log.transactionHash) {
      throw new Error("Invalid BSC log");
    }
    if (receipts.has(log.transactionHash)) continue;
    if (receipts.size >= 100) {
      // Finish an oversized first block so retries cannot stall on it.
      end = block === from ? from : block - 1;
      break;
    }
    receipts.set(log.transactionHash, null);
  }
  for (const log of logs) {
    if (Number(log.blockNumber) > end) break;
    const txHash = log.transactionHash;
    let receipt = receipts.get(txHash);
    if (!receipt) {
      receipt = await request("eth_getTransactionReceipt", [txHash], result => Array.isArray(result.logs));
      receipts.set(txHash, receipt);
    }
    for (const alpha of byTopic.get(log.topics[2].toLowerCase())) {
      const move = parseBscSwap(log, receipt, alpha.address.toLowerCase());
      if (move.amountIn === "0") continue;
      alpha.mirrors ??= await getActiveMirrors(alpha.address, "bsc", env);
      for (const mirror of alpha.mirrors) {
        const scaled = calculateScaled(move.amountIn, mirror.caps);
        if (scaled === "0") continue;
        await storePending({
          userId: mirror.userId,
          alpha: alpha.address,
          chain: "bsc",
          tokenIn: move.tokenIn,
          tokenOut: move.tokenOut,
          amountIn: scaled,
          moveTx: txHash,
          detectedAt: Date.now()
        }, env);
      }
    }
  }
  await env.DB.prepare(`INSERT INTO bsc_scan_state (id, last_block, updated_at) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET last_block = excluded.last_block, updated_at = excluded.updated_at
    WHERE excluded.last_block > bsc_scan_state.last_block`).bind(end, Date.now()).run();
}
__name(runBscDetection, "runBscDetection");
function parseBscSwap(log, receipt, alphaAddr) {
  const data = log.data;
  const amount0In = BigInt("0x" + data.slice(2, 66)).toString();
  const amount1In = BigInt("0x" + data.slice(66, 130)).toString();
  // Validate both output words before processing the swap.
  BigInt("0x" + data.slice(130, 194));
  BigInt("0x" + data.slice(194, 258));
  let tokenIn = "0xUNKNOWN", tokenOut = "0xUNKNOWN", amountIn = "0";
  const transfers = receipt.logs.filter(
    (l) => l.topics && l.topics[0] === TRANSFER_TOPIC && (l.topics[1] && l.topics[1].toLowerCase().includes(alphaAddr.slice(2)) || l.topics[2] && l.topics[2].toLowerCase().includes(alphaAddr.slice(2)))
  );
  if (transfers.length > 0) {
    const outT = transfers.find((t) => t.topics[1] && t.topics[1].toLowerCase().includes(alphaAddr.slice(2)));
    const inT = transfers.find((t) => t.topics[2] && t.topics[2].toLowerCase().includes(alphaAddr.slice(2)));
    if (outT) {
      tokenIn = "0x" + outT.address.slice(2).toLowerCase().padStart(40, "0");
      amountIn = BigInt("0x" + outT.data.slice(2)).toString();
    }
    if (inT) tokenOut = "0x" + inT.address.slice(2).toLowerCase().padStart(40, "0");
  } else {
    amountIn = BigInt(amount0In) > 0n ? amount0In : amount1In;
  }
  return { tokenIn, tokenOut, amountIn };
}
__name(parseBscSwap, "parseBscSwap");
async function handleSolanaWebhook(request, env) {
  let events;
  try {
    events = await request.json();
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  if (!webhookBody.safeParse(events).success) return new Response("Invalid request", { status: 400 });
  const list = Array.isArray(events) ? events : [events];
  for (const ev of list) {
    try {
      if (!isSolanaMove(ev)) continue;
      const move = parseSolana(ev);
      if (!move.wallet || !move.signature) continue;
      await env.DB.prepare(`
        INSERT OR IGNORE INTO solana_moves (wallet, signature, type, token_in, token_out, amount_in, amount_out, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(move.wallet, move.signature, move.type, move.tokenIn, move.tokenOut, move.amountIn, move.amountOut, move.timestamp).run();
      if (!move.tokenIn || !move.tokenOut || move.tokenIn === move.tokenOut || (baseUnits(move.amountIn) ?? 0n) <= 0n) {
        continue;
      }
      const mirrors = await getActiveMirrors(move.wallet, "solana", env);
      for (const m of mirrors) {
        const scaled = calculateScaled(move.amountIn, m.caps);
        if ((baseUnits(scaled) ?? 0n) <= 0n) continue;
        await storePending({
          userId: m.userId,
          alpha: move.wallet,
          chain: "solana",
          tokenIn: move.tokenIn,
          tokenOut: move.tokenOut,
          amountIn: scaled,
          moveTx: move.signature,
          detectedAt: Date.now()
        }, env);
      }
    } catch {
      console.error("Solana webhook event failed");
    }
  }
  return new Response("ok");
}
__name(handleSolanaWebhook, "handleSolanaWebhook");
function isSolanaMove(ev) {
  return ev?.type === "SWAP" || Boolean(ev?.events?.swap) || (ev?.instructions || []).some((i) => i.program === "Jupiter" || i.programId?.includes("JUP"));
}
__name(isSolanaMove, "isSolanaMove");
function parseSolana(ev) {
  const swap = ev?.events?.swap;
  const wallet = ev?.feePayer || swap?.nativeInput?.account || swap?.tokenInputs?.[0]?.userAccount || ev?.account || ev?.signer || "";
  const signature = ev?.signature || ev?.transactionSignature || "";

  let tokenIn = null;
  let tokenOut = null;
  let amountIn = "0";
  let amountOut = "0";

  // 1. Prefer structured Helius Enhanced swap event when available.
  if (swap && typeof swap === "object") {
    if (swap.nativeInput?.amount != null && (baseUnits(swap.nativeInput.amount) ?? 0n) > 0n) {
      tokenIn = WSOL_MINT;
      amountIn = String(swap.nativeInput.amount);
    } else if (Array.isArray(swap.tokenInputs)) {
      const ti = swap.tokenInputs.find(t => t?.mint && (baseUnits(extractTransferAmount(t)) ?? 0n) > 0n) || swap.tokenInputs[0];
      if (ti?.mint) {
        tokenIn = ti.mint;
        amountIn = extractTransferAmount(ti);
      }
    }

    if (swap.nativeOutput?.amount != null && (baseUnits(swap.nativeOutput.amount) ?? 0n) > 0n) {
      tokenOut = WSOL_MINT;
      amountOut = String(swap.nativeOutput.amount);
    } else if (Array.isArray(swap.tokenOutputs)) {
      const to = swap.tokenOutputs.find(t => t?.mint && (baseUnits(extractTransferAmount(t)) ?? 0n) > 0n) || swap.tokenOutputs[0];
      if (to?.mint) {
        tokenOut = to.mint;
        amountOut = extractTransferAmount(to);
      }
    }
  }

  // 2. Fallback to tokenTransfers (matched by trader wallet, or positional [0]/[1] for legacy payloads).
  const transfers = Array.isArray(ev?.tokenTransfers) ? ev.tokenTransfers : [];
  if (!tokenIn || (baseUnits(amountIn) ?? 0n) <= 0n) {
    const outTransfer = transfers.find(t => t?.fromUserAccount === wallet && t?.mint && (baseUnits(extractTransferAmount(t)) ?? 0n) > 0n)
      || transfers[0];
    if (outTransfer?.mint) {
      tokenIn = outTransfer.mint;
      amountIn = extractTransferAmount(outTransfer);
    }
  }
  if (!tokenOut || (baseUnits(amountOut) ?? 0n) <= 0n) {
    const inTransfer = transfers.find(t => t?.toUserAccount === wallet && t?.mint && t.mint !== tokenIn && (baseUnits(extractTransferAmount(t)) ?? 0n) > 0n)
      || transfers.find((t, idx) => idx > 0 && t?.mint && t.mint !== tokenIn)
      || transfers[1];
    if (inTransfer?.mint) {
      tokenOut = inTransfer.mint;
      amountOut = extractTransferAmount(inTransfer);
    }
  }

  // 3. Fallback to nativeTransfers for SOL leg if still missing.
  const nativeTransfers = Array.isArray(ev?.nativeTransfers) ? ev.nativeTransfers : [];
  if ((!tokenIn || (baseUnits(amountIn) ?? 0n) <= 0n) && nativeTransfers.length) {
    const sent = nativeTransfers
      .filter(t => t?.fromUserAccount === wallet && t?.toUserAccount !== wallet && (baseUnits(t?.amount) ?? 0n) > 0n)
      .sort((a, b) => (baseUnits(b.amount) ?? 0n) > (baseUnits(a.amount) ?? 0n) ? 1 : -1)[0];
    if (sent) {
      tokenIn = WSOL_MINT;
      amountIn = String(sent.amount);
    }
  }
  if ((!tokenOut || (baseUnits(amountOut) ?? 0n) <= 0n) && nativeTransfers.length) {
    const recvd = nativeTransfers
      .filter(t => t?.toUserAccount === wallet && t?.fromUserAccount !== wallet && (baseUnits(t?.amount) ?? 0n) > 0n)
      .sort((a, b) => (baseUnits(b.amount) ?? 0n) > (baseUnits(a.amount) ?? 0n) ? 1 : -1)[0];
    if (recvd && tokenIn !== WSOL_MINT) {
      tokenOut = WSOL_MINT;
      amountOut = String(recvd.amount);
    }
  }

  return {
    wallet,
    signature,
    type: "SWAP",
    tokenIn,
    tokenOut,
    amountIn: amountIn || "0",
    amountOut: amountOut || "0",
    timestamp: ev?.timestamp || Math.floor(Date.now() / 1e3)
  };
}
__name(parseSolana, "parseSolana");
async function storePending(data, env) {
  const isBsc = data.chain === "bsc";
  const table = isBsc ? "pending_bsc_mirrors" : "pending_solana_mirrors";
  const sql = isBsc ? `INSERT OR IGNORE INTO ${table} (user_id, alpha_wallet, token_in, token_out, amount_in, move_tx, detected_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')` : `INSERT OR IGNORE INTO ${table} (user_id, alpha_wallet, move_signature, scaled_amount, created_at, status) VALUES (?, ?, ?, ?, ?, 'pending')`;
  const binds = isBsc ? [data.userId, data.alpha, data.tokenIn, data.tokenOut, data.amountIn, data.moveTx, data.detectedAt] : [data.userId, data.alpha, data.moveTx, data.amountIn, data.detectedAt];
  await env.DB.prepare(sql).bind(...binds).run();
}
__name(storePending, "storePending");
async function getUnifiedPendingMirrors(userId, env) {
  const [bscRes, solRes] = await Promise.all([
    env.DB.prepare(`SELECT *, 'bsc' as chain FROM pending_bsc_mirrors WHERE user_id=? AND status='pending' ORDER BY detected_at DESC LIMIT 5`).bind(userId).all(),
    env.DB.prepare(`SELECT p.*, 'solana' as chain, p.scaled_amount AS amount_in, m.token_in, m.token_out,
      (SELECT u.caps FROM user_mirrors u WHERE u.user_id = p.user_id AND u.alpha_wallet = p.alpha_wallet AND u.chain = 'solana' ORDER BY u.id DESC LIMIT 1) AS mirror_caps
      FROM pending_solana_mirrors p LEFT JOIN solana_moves m
      ON m.signature = p.move_signature AND m.wallet = p.alpha_wallet
      WHERE p.user_id=? AND p.status='pending' ORDER BY p.created_at DESC LIMIT 5`).bind(userId).all()
  ]);
  const solRows = (solRes.results || []).map(({ mirror_caps, ...row }) => {
    const caps = parseCaps(mirror_caps);
    const slippageBps = Number.isInteger(caps?.slippageBps) ? caps.slippageBps : DEFAULT_SOLANA_CAPS.slippageBps;
    return { ...row, slippage_bps: slippageBps };
  });
  return Response.json({ pending: [...bscRes.results || [], ...solRows] }, { headers: { "Cache-Control": "private, no-store" } });
}
__name(getUnifiedPendingMirrors, "getUnifiedPendingMirrors");
async function getActiveMirrors(alpha, chain, env) {
  const res = await env.DB.prepare(
    `SELECT user_id as userId, caps FROM user_mirrors WHERE alpha_wallet=? AND chain=? AND active=1`
  ).bind(alpha, chain).all();
  return (res.results || []).map((r) => ({ userId: r.userId, caps: parseCaps(r.caps) }));
}
__name(getActiveMirrors, "getActiveMirrors");
async function getTrackedBscAlphas(env) {
  const res = await env.DB.prepare(
    `SELECT DISTINCT alpha_wallet as address FROM user_mirrors WHERE chain = 'bsc' AND active = 1`
  ).all();
  return res.results || [];
}
__name(getTrackedBscAlphas, "getTrackedBscAlphas");
function baseUnits(value) {
  if (typeof value === "bigint") return value >= 0n ? value : null;
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? BigInt(Math.floor(value)) : null;
  if (typeof value !== "string") return null;
  // Keep decimal strings out of floating point, even above MAX_SAFE_INTEGER.
  const match = /^\+?(?:(\d+)(?:\.\d*)?|\.\d+)$/.exec(value.trim());
  return match ? BigInt(match[1] || "0") : null;
}
__name(baseUnits, "baseUnits");
function calculateScaled(original, caps) {
  let amount = 0n;
  try {
    amount = baseUnits(original) ?? 0n;
    const cap = baseUnits(caps?.perTrade);
    if (cap !== null && cap < amount) amount = cap;
  } catch {
    // A malformed cap must not interrupt the batch.
  }
  return amount.toString();
}
__name(calculateScaled, "calculateScaled");
export {
  buildHeliusWebhookPayload,
  estimateHeliusPriorityFee,
  getHeliusRpcEndpoints,
  calculateScaled,
  getTrackedBscAlphas,
  parseCaps,
  parseSolana,
  runBscDetection,
  solanaAddressSchema,
  solanaCapsSchema,
  syncHeliusWebhook,
  cloudflare_lowest_cost_keeper_default as default
};
//# sourceMappingURL=cloudflare-lowest-cost-keeper.js.map

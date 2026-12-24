/**
 * Multichain signal watcher helpers for the keeper cron (workers/pipeline-cron.mjs).
 *
 * Routes each active mirror by its alpha-wallet address family:
 *   0x...  EVM      -> each allowed chain among the 10 EVM watch chains
 *   r...   XRPL     -> xrpl   (account_tx over JSON-RPC)
 *   G...   Stellar  -> stellar (Horizon account operations)
 *   T...   TRON     -> tron  (TronGrid account transactions)
 * Solana and anything unrecognized are skipped (Solana stays on its own path).
 *
 * Non-EVM chains are paper / client-sign only: the watcher only records signals and
 * never signs or submits anything.
 */

export const EVM_WATCH_CHAIN_KEYS = [
  "ethereum",
  "base",
  "arbitrum",
  "optimism",
  "polygon",
  "unichain",
  "linea",
  "bsc",
  "avalanche",
  "scroll",
];

export const NON_EVM_WATCH_CHAIN_KEYS = ["xrpl", "stellar", "tron"];

/** Chains where a keeper-signed MirrorRouter tx can run (live execution allowlist). */
export const LIVE_KEEPER_CHAIN_KEYS = ["base", "arbitrum", "optimism"];

const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
const XRPL_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const TRON_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
const STELLAR_RE = /^G[A-Z2-7]{55}$/;

/** Address family of an alpha wallet: "evm" | "xrpl" | "tron" | "stellar" | null. */
export function alphaAddressFamily(address) {
  const a = String(address ?? "").trim();
  if (EVM_RE.test(a)) return "evm";
  if (XRPL_RE.test(a)) return "xrpl";
  if (TRON_RE.test(a)) return "tron";
  if (STELLAR_RE.test(a)) return "stellar";
  return null;
}

/**
 * Watch targets for one mirror: [{ chain, wallet, family }].
 * EVM wallets keep their checksummed form when normalizeEvm is given.
 */
export function watchTargetsForMirror(mirror, normalizeEvm = (a) => a) {
  if (!mirror || mirror.status !== "active" || typeof mirror.alphaWallet !== "string") return [];
  const raw = mirror.alphaWallet.trim();
  const family = alphaAddressFamily(raw);
  if (!family) return [];
  const allowed = Array.isArray(mirror.allowedChains) ? mirror.allowedChains : null;

  if (family === "evm") {
    let wallet;
    try {
      wallet = normalizeEvm(raw.toLowerCase());
    } catch {
      return [];
    }
    const chains = allowed ?? ["base"];
    return EVM_WATCH_CHAIN_KEYS.filter((c) => chains.includes(c)).map((chain) => ({
      chain,
      wallet,
      family,
    }));
  }

  // Non-EVM: poll the wallet's own chain unless allowedChains explicitly excludes it.
  if (allowed && allowed.length > 0 && !allowed.includes(family)) return [];
  return [{ chain: family, wallet: raw, family }];
}

/** paper for paper mirrors; client_sign when a live mirror follows this non-EVM alpha (user signs in their wallet). */
export function nonEvmExecutionMode(mirrors, chain, wallet) {
  const live = (mirrors ?? []).some(
    (m) =>
      m &&
      m.status === "active" &&
      m.mode === "live" &&
      String(m.alphaWallet ?? "") === wallet &&
      (m.allowedChains ?? [chain]).includes(chain),
  );
  return live && chain === "xrpl" ? "client_sign" : "paper";
}

export const NON_EVM_TIMEOUT_MS = 6_000;

async function fetchWithTimeout(fetchImpl, url, init = {}, timeoutMs = NON_EVM_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- XRPL

export const XRPL_PUBLIC_RPCS = ["https://xrplcluster.com", "https://s1.ripple.com:51234"];

export function xrplRpcUrls(env = {}) {
  const out = [];
  for (const url of [env.XRPL_RPC_URL, env.RPC_URL_XRPL, ...XRPL_PUBLIC_RPCS]) {
    const trimmed = typeof url === "string" ? url.trim() : "";
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/**
 * Latest XRPL account activity. Returns { cursor, hashes, types, ledgerSeq } where cursor is the
 * newest tx hash ("none" for an account with no transactions), or null when every endpoint failed.
 */
export async function fetchXrplActivity(wallet, env = {}, fetchImpl = fetch) {
  for (const url of xrplRpcUrls(env)) {
    try {
      const res = await fetchWithTimeout(fetchImpl, url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          method: "account_tx",
          params: [{ account: wallet, ledger_index_min: -1, ledger_index_max: -1, limit: 10, forward: false }],
        }),
      });
      if (!res.ok) continue;
      const json = await res.json();
      const result = json?.result;
      if (!result) continue;
      if (result.status === "error") {
        // Unfunded / unknown account: nothing to watch yet, but a valid baseline.
        if (result.error === "actNotFound") return { cursor: "none", hashes: [], types: [], ledgerSeq: null };
        continue;
      }
      const rows = Array.isArray(result.transactions) ? result.transactions : [];
      const hashes = [];
      const types = [];
      let ledgerSeq = null;
      for (const row of rows) {
        const tx = row?.tx ?? row?.tx_json ?? row;
        const hash = tx?.hash ?? row?.hash;
        if (typeof hash !== "string" || !hash) continue;
        hashes.push(hash.toUpperCase());
        types.push(tx?.TransactionType ?? null);
        if (ledgerSeq == null) ledgerSeq = tx?.ledger_index ?? row?.ledger_index ?? null;
      }
      return { cursor: hashes[0] ?? "none", hashes, types, ledgerSeq };
    } catch {
      /* try next endpoint */
    }
  }
  return null;
}

// ---------------------------------------------------------------- Stellar

export const STELLAR_PUBLIC_HORIZON_URL = "https://horizon.stellar.org";

export function stellarHorizonBase(env = {}) {
  const override = typeof env.STELLAR_HORIZON_URL === "string" ? env.STELLAR_HORIZON_URL.trim() : "";
  return (override || STELLAR_PUBLIC_HORIZON_URL).replace(/\/+$/, "");
}

/** Latest Stellar account operations from Horizon (one retry on transient failure). */
export async function fetchStellarActivity(wallet, env = {}, fetchImpl = fetch) {
  const url = `${stellarHorizonBase(env)}/accounts/${encodeURIComponent(wallet)}/operations?order=desc&limit=5`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchWithTimeout(fetchImpl, url, { headers: { accept: "application/json" } });
      if (res.status === 404) return { cursor: "none", hashes: [], types: [], ledgerSeq: null };
      if (!res.ok) {
        if (res.status === 429 || res.status >= 500) {
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 450));
            continue;
          }
        }
        return null;
      }
      const json = await res.json();
      const records = Array.isArray(json?._embedded?.records) ? json._embedded.records : [];
      const hashes = [];
      const types = [];
      for (const rec of records) {
        const hash = rec?.transaction_hash;
        if (typeof hash === "string" && hash && !hashes.includes(hash.toLowerCase())) hashes.push(hash.toLowerCase());
        types.push(rec?.type ?? null);
      }
      return { cursor: hashes[0] ?? "none", hashes, types, ledgerSeq: null };
    } catch {
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 450));
        continue;
      }
      return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------- TRON

export const TRONGRID_BASE = "https://api.trongrid.io";

/** Latest TRON account transactions from TronGrid (keyed when TRONGRID_API_KEY is set). */
export async function fetchTronActivity(wallet, env = {}, fetchImpl = fetch) {
  const url = `${TRONGRID_BASE}/v1/accounts/${encodeURIComponent(wallet)}/transactions?limit=5&order_by=block_timestamp,desc`;
  const headers = { accept: "application/json" };
  const key = typeof env.TRONGRID_API_KEY === "string" ? env.TRONGRID_API_KEY.trim() : "";
  if (key) headers["TRON-PRO-API-KEY"] = key;
  try {
    const res = await fetchWithTimeout(fetchImpl, url, { headers });
    if (!res.ok) return null;
    const json = await res.json();
    if (json && json.success === false) return null;
    const rows = Array.isArray(json?.data) ? json.data : [];
    const hashes = [];
    const types = [];
    for (const row of rows) {
      const id = row?.txID;
      if (typeof id !== "string" || !id) continue;
      hashes.push(id.toLowerCase());
      types.push(row?.raw_data?.contract?.[0]?.type ?? null);
    }
    return { cursor: hashes[0] ?? "none", hashes, types, ledgerSeq: null };
  } catch {
    return null;
  }
}

export async function fetchNonEvmActivity(chain, wallet, env = {}, fetchImpl = fetch) {
  if (chain === "xrpl") return fetchXrplActivity(wallet, env, fetchImpl);
  if (chain === "stellar") return fetchStellarActivity(wallet, env, fetchImpl);
  if (chain === "tron") return fetchTronActivity(wallet, env, fetchImpl);
  return null;
}

/**
 * Delta detection for cursor-based (non-EVM) watchers.
 * prev === undefined -> baseline only. Returns { changed, newCount, newHashes }.
 */
export function cursorDelta(prev, activity) {
  if (!activity || prev === undefined) return { changed: false, newCount: 0, newHashes: [] };
  const prevCursor = typeof prev === "object" && prev !== null ? prev.cursor : prev;
  if (String(prevCursor) === String(activity.cursor)) return { changed: false, newCount: 0, newHashes: [] };
  const idx = activity.hashes.findIndex((h) => String(h) === String(prevCursor));
  const fresh = idx >= 0 ? activity.hashes.slice(0, idx) : activity.hashes;
  return {
    changed: true,
    newCount: Math.max(1, fresh.length),
    newHashes: fresh.slice(0, 5),
  };
}

/** True when a queue/execution row already references this non-EVM tx hash. */
export function nonEvmHashKnown(rows, chain, wallet, hash) {
  if (!hash) return false;
  const h = String(hash).toLowerCase();
  const w = String(wallet).toLowerCase();
  return (rows ?? []).some((row) => {
    if (!row || String(row.chain ?? "").toLowerCase() !== chain) return false;
    if (String(row.alphaWallet ?? "").toLowerCase() !== w) return false;
    return [row.txHash, row.alphaTxHash, ...(Array.isArray(row.txHashes) ? row.txHashes : [])]
      .some((v) => typeof v === "string" && v.toLowerCase() === h);
  });
}

import { heliusSolanaRpcUrl } from "../../lib/indexer/shared/rpc-endpoints.mjs";

const JUPITER_V6 = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const SOLANA_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function heliusApiKey(env) {
  return env.HELIUS_API_KEY?.trim() || null;
}

async function heliusJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`Helius HTTP ${res.status}`);
  return res.json();
}

export async function discoverSolanaWallets(env, limit = 20) {
  const key = heliusApiKey(env);
  if (!key) return [];
  env.indexerBudget?.noteCall();
  try {
    const rows = await heliusJson(
      `https://api.helius.xyz/v0/addresses/${JUPITER_V6}/transactions?api-key=${encodeURIComponent(key)}&limit=50`,
    );
    const found = new Map();
    for (const tx of Array.isArray(rows) ? rows : []) {
      const candidates = [
        tx.feePayer,
        ...(Array.isArray(tx.accountData) ? tx.accountData.map((a) => a.account) : []),
      ];
      for (const address of candidates) {
        if (!SOLANA_ADDR.test(address) || address === JUPITER_V6) continue;
        const prev = found.get(address) ?? { address, chains: ["solana"], lastSeen: 0, source: "helius-jupiter" };
        prev.lastSeen = Math.max(prev.lastSeen, Number(tx.timestamp) || 0);
        found.set(address, prev);
        if (found.size >= limit) break;
      }
      if (found.size >= limit) break;
    }
    return [...found.values()];
  } catch (err) {
    if (env.indexerBudget?.noteError(err)) throw err;
    console.warn(`solana-discover: ${err.message}`);
    return [];
  }
}

export async function fetchSolanaWalletActivity(env, address, limit = 25) {
  const key = heliusApiKey(env);
  if (!key || !SOLANA_ADDR.test(address)) return [];
  env.indexerBudget?.noteCall();
  const rows = await heliusJson(
    `https://api.helius.xyz/v0/addresses/${address}/transactions?api-key=${encodeURIComponent(key)}&limit=${limit}`,
  );
  return Array.isArray(rows) ? rows : [];
}

export function heliusTxsToTransfers(address, txs) {
  const rows = [];
  for (const tx of txs ?? []) {
    const ts = Number(tx.timestamp) || 0;
    for (const t of tx.tokenTransfers ?? []) {
      rows.push({
        hash: tx.signature,
        from: t.fromUserAccount,
        to: t.toUserAccount,
        value: String(Math.round(Number(t.tokenAmount ?? 0) * 1e9)),
        tokenSymbol: "SPL",
        tokenDecimal: 9,
        contractAddress: t.mint ?? "",
        timeStamp: ts,
        chain: "solana",
      });
    }
    for (const t of tx.nativeTransfers ?? []) {
      rows.push({
        hash: tx.signature,
        from: t.fromUserAccount,
        to: t.toUserAccount,
        value: String(t.amount ?? 0),
        tokenSymbol: "SOL",
        tokenDecimal: 9,
        contractAddress: "",
        timeStamp: ts,
        chain: "solana",
      });
    }
  }
  return rows.filter((row) => row.from && row.to);
}

export function heliusConfigured(env) {
  return Boolean(heliusApiKey(env) || heliusSolanaRpcUrl(env));
}

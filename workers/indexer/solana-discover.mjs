import { heliusSolanaRpcUrl } from "../../lib/indexer/shared/rpc-endpoints.mjs";

const JUPITER_V6 = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const SOLANA_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const SOL_MINT = "So11111111111111111111111111111111111111112";

export const SOLANA_TOKEN_META = {
  [SOL_MINT]: { symbol: "SOL", decimals: 9 },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: "USDC", decimals: 6 },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: "USDT", decimals: 6 },
};

function heliusApiKey(env) {
  return env.HELIUS_API_KEY?.trim() || null;
}

async function heliusJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(8_000) });
  if (!res.ok) throw new Error(`Helius HTTP ${res.status}`);
  return res.json();
}

function rawAmount(uiAmount, decimals) {
  const amount = Number(uiAmount ?? 0);
  if (!Number.isFinite(amount) || amount <= 0) return "0";
  const scale = 10 ** decimals;
  return String(Math.round(amount * scale));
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
      const address = tx.feePayer;
      if (!SOLANA_ADDR.test(address) || address === JUPITER_V6) continue;
      const prev = found.get(address) ?? { address, chains: ["solana"], lastSeen: 0, source: "helius-jupiter" };
      prev.lastSeen = Math.max(prev.lastSeen, Number(tx.timestamp) || 0);
      found.set(address, prev);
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
      const mint = t.mint ?? "";
      const meta = SOLANA_TOKEN_META[mint];
      const decimals = Number(t.decimals ?? meta?.decimals ?? Number.NaN);
      const uiAmount = Number(t.tokenAmount ?? 0);
      rows.push({
        hash: tx.signature,
        from: t.fromUserAccount,
        to: t.toUserAccount,
        value: Number.isFinite(decimals) ? rawAmount(uiAmount, decimals) : "0",
        uiAmount,
        tokenSymbol: t.symbol || meta?.symbol || mint,
        tokenDecimal: Number.isFinite(decimals) ? decimals : null,
        contractAddress: mint,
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
        contractAddress: SOL_MINT,
        timeStamp: ts,
        chain: "solana",
      });
    }
  }
  return rows.filter((row) => row.from && row.to);
}

export async function priceSolanaTransfers(transfers, env = {}) {
  const ids = new Set([SOL_MINT]);
  for (const row of transfers ?? []) {
    if (row.contractAddress) ids.add(row.contractAddress);
  }
  const prices = new Map();
  const mints = [...ids];
  for (let i = 0; i < mints.length; i += 50) {
    const batch = mints.slice(i, i + 50);
    try {
      env.indexerBudget?.noteCall();
      let res;
      for (let attempt = 0; ; attempt++) {
        res = await fetch(`https://api.jup.ag/price/v3?ids=${batch.join(",")}`, {
          signal: AbortSignal.timeout(8_000),
        });
        if (res.status !== 429 || attempt >= 4) break;
        await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempt));
      }
      if (res.status === 429) {
        console.warn("solana-price: Jupiter HTTP 429");
        continue;
      }
      if (!res.ok) throw new Error(`Jupiter HTTP ${res.status}`);
      const body = await res.json();
      for (const [mint, quote] of Object.entries(body ?? {})) {
        const usd = Number(quote?.usdPrice);
        if (Number.isFinite(usd) && usd > 0) {
          prices.set(mint, { usd, decimals: Number(quote?.decimals) });
        }
      }
    } catch (err) {
      if (env.indexerBudget?.noteError(err)) throw err;
      console.warn(`solana-price: ${err.message}`);
    }
  }

  return (transfers ?? []).map((row) => {
    const mint = row.contractAddress || (row.tokenSymbol === "SOL" ? SOL_MINT : "");
    const quote = mint ? prices.get(mint) : null;
    const meta = SOLANA_TOKEN_META[mint];
    const decimals = Number.isFinite(quote?.decimals)
      ? quote.decimals
      : Number.isFinite(row.tokenDecimal)
        ? row.tokenDecimal
        : meta?.decimals;
    const value = row.uiAmount != null && Number.isFinite(decimals)
      ? rawAmount(row.uiAmount, decimals)
      : row.value;
    return {
      ...row,
      value,
      contractAddress: mint || row.contractAddress,
      tokenSymbol: meta?.symbol || row.tokenSymbol,
      tokenDecimal: Number.isFinite(decimals) ? decimals : row.tokenDecimal,
      priceUsd: quote?.usd ?? row.priceUsd,
    };
  });
}

export function heliusConfigured(env) {
  return Boolean(heliusApiKey(env) || heliusSolanaRpcUrl(env));
}

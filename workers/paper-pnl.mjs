/**
 * Deterministic paper-mode PnL from real market prices (Alchemy Prices API).
 *
 * A paper fill buys `tradeUsd` worth of the mirrored asset at the entry price.
 *   quantity   = tradeUsd / entryPriceUsd
 *   pnlUsd     = quantity * (markPriceUsd - entryPriceUsd) - estimatedCostUsd
 * At the moment of the fill mark == entry, so PnL is 0 minus the estimated
 * round-trip cost. If no live price is available, PnL is 0 and priceSource is
 * "unavailable"; no number is ever invented.
 */

export const PAPER_COST_BPS = 30; // estimated swap fee + slippage, round trip (0.30%)
export const PRICE_SOURCE = "alchemy-prices";
export const XRPL_PRICE_SOURCE = "xrpl-dex-rlusd";
const XRPL_PUBLIC_RPCS = ["https://xrplcluster.com", "https://s1.ripple.com:51234"];
const RLUSD = { currency: "524C555344000000000000000000000000000000", issuer: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De" };
const TIMEOUT_MS = 8_000;
const NATIVE_ADDRESS = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

export const ALCHEMY_PRICE_NETWORK = {
  ethereum: "eth-mainnet",
  base: "base-mainnet",
  arbitrum: "arb-mainnet",
  optimism: "opt-mainnet",
  polygon: "polygon-mainnet",
  bsc: "bnb-mainnet",
  unichain: "unichain-mainnet",
  linea: "linea-mainnet",
  avalanche: "avax-mainnet",
  scroll: "scroll-mainnet",
};

export const NATIVE_SYMBOL = {
  ethereum: "ETH",
  base: "ETH",
  arbitrum: "ETH",
  optimism: "ETH",
  polygon: "POL",
  bsc: "BNB",
  unichain: "ETH",
  linea: "ETH",
  avalanche: "AVAX",
  scroll: "ETH",
  tron: "TRX",
};

function round(value, digits) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function positive(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function estimatedPaperCostUsd(tradeUsd, bps = PAPER_COST_BPS) {
  const usd = Number(tradeUsd);
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return round((usd * bps) / 10_000, 4);
}

/** Mark-to-market PnL in USD for a paper position opened with tradeUsd. */
export function markToMarketPnlUsd({ tradeUsd, entryPriceUsd, markPriceUsd, estimatedCostUsd = 0 }) {
  const entry = positive(entryPriceUsd);
  const mark = positive(markPriceUsd);
  const usd = Number(tradeUsd);
  if (entry === null || mark === null || !Number.isFinite(usd) || usd < 0) return 0;
  const quantity = usd / entry;
  return round(quantity * (mark - entry) - (Number(estimatedCostUsd) || 0), 2);
}

/** Which asset a paper trade tracks: token from the detected alpha trade, else the chain's native coin. */
export function paperAssetFor(entry, chain) {
  const token = String(entry?.tokenAddress ?? entry?.buyToken ?? "").toLowerCase();
  if (/^0x[0-9a-f]{40}$/.test(token)) {
    return { kind: "token", chain, tokenAddress: token, symbol: entry?.tokenSymbol ?? null };
  }
  if (String(chain ?? "").toLowerCase() === "xrpl") {
    // XRPL paper mirrors track XRP in USD (the traded pair is XRP against USD stablecoins).
    return { kind: "native", chain: "xrpl", tokenAddress: null, symbol: "XRP" };
  }
  const symbol = NATIVE_SYMBOL[chain] ?? null;
  return { kind: "native", chain, tokenAddress: null, symbol };
}

function usdFrom(prices) {
  const value = prices?.find?.((p) => String(p?.currency ?? "").toLowerCase() === "usd")?.value;
  return positive(value);
}

async function fetchJson(fetchImpl, url, init) {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) return null;
  return res.json();
}

function amountValue(amt) {
  if (typeof amt === "string") return Number(amt) / 1_000_000;
  if (amt && typeof amt === "object") return Number(amt.value);
  return NaN;
}

/**
 * Live XRP/USD from the XRPL DEX XRP/RLUSD order book (RLUSD is a USD stablecoin).
 * Best ask = cheapest RLUSD the book sells per XRP. Returns null on any failure.
 */
export async function fetchXrplXrpUsd(fetchImpl = fetch) {
  for (const url of XRPL_PUBLIC_RPCS) {
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          method: "book_offers",
          params: [{ taker_gets: RLUSD, taker_pays: { currency: "XRP" }, limit: 5, ledger_index: "validated" }],
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) continue;
      const json = await res.json();
      for (const offer of json?.result?.offers ?? []) {
        const rlusd = amountValue(offer?.TakerGets);
        const xrp = amountValue(offer?.TakerPays);
        const funds = offer?.owner_funds === undefined ? rlusd : Number(offer.owner_funds);
        if (!(rlusd > 0) || !(xrp > 0) || !(funds > 0)) continue;
        const price = rlusd / xrp;
        // Sanity band: reject obviously broken books rather than record a bad price.
        if (price > 0.01 && price < 1000) return price;
      }
    } catch {
      /* try next public node */
    }
  }
  return null;
}

/**
 * Fetch current USD prices for a list of assets. Returns Map assetKey -> price|null. Never throws.
 * The returned Map also carries .sources (assetKey -> price source label) when a price was found.
 */
export async function fetchPaperPrices(assets, apiKey, fetchImpl = fetch) {
  const out = new Map();
  const sources = new Map();
  Object.defineProperty(out, "sources", { value: sources, enumerable: false });
  const list = [...new Map(assets.map((a) => [assetKey(a), a])).values()];
  for (const asset of list) out.set(assetKey(asset), null);
  if (!list.length) return out;

  const tokens = list.filter((a) => a.kind === "token" && ALCHEMY_PRICE_NETWORK[a.chain]);
  for (let i = 0; i < tokens.length; i += 25) {
    const chunk = tokens.slice(i, i + 25);
    try {
      const json = await fetchJson(fetchImpl, `https://api.g.alchemy.com/prices/v1/${apiKey}/tokens/by-address`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          addresses: chunk.map((a) => ({ network: ALCHEMY_PRICE_NETWORK[a.chain], address: a.tokenAddress })),
        }),
      });
      for (const row of json?.data ?? []) {
        const match = chunk.find(
          (a) =>
            ALCHEMY_PRICE_NETWORK[a.chain] === row?.network &&
            a.tokenAddress === String(row?.address ?? "").toLowerCase(),
        ) ?? chunk.find((a) => a.tokenAddress === String(row?.address ?? "").toLowerCase());
        if (match) {
          const p = usdFrom(row?.prices);
          out.set(assetKey(match), p);
          if (p !== null) sources.set(assetKey(match), PRICE_SOURCE);
        }
      }
    } catch {
      /* leave null -> unavailable */
    }
  }

  const natives = apiKey ? list.filter((a) => a.kind !== "token" && a.symbol) : [];
  const symbols = [...new Set(natives.map((a) => a.symbol))];
  if (symbols.length) {
    try {
      const query = symbols.map((s) => `symbols=${encodeURIComponent(s)}`).join("&");
      const json = await fetchJson(
        fetchImpl,
        `https://api.g.alchemy.com/prices/v1/${apiKey}/tokens/by-symbol?${query}`,
        { method: "GET" },
      );
      const bySymbol = new Map();
      for (const row of json?.data ?? []) {
        bySymbol.set(String(row?.symbol ?? "").toUpperCase(), usdFrom(row?.prices));
      }
      for (const asset of natives) {
        const p = bySymbol.get(asset.symbol) ?? null;
        out.set(assetKey(asset), p);
        if (p !== null) sources.set(assetKey(asset), PRICE_SOURCE);
      }
    } catch {
      /* leave null -> unavailable */
    }
  }
  // XRP fallback: Alchemy Prices first (above), then the public XRPL DEX XRP/RLUSD book.
  const xrpMissing = list.filter((a) => a.symbol === "XRP" && a.kind !== "token" && out.get(assetKey(a)) === null);
  if (xrpMissing.length) {
    const p = await fetchXrplXrpUsd(fetchImpl);
    if (p !== null) {
      for (const asset of xrpMissing) {
        out.set(assetKey(asset), p);
        sources.set(assetKey(asset), XRPL_PRICE_SOURCE);
      }
    }
  }
  return out;
}

export function priceSourceOf(prices, asset) {
  return prices?.sources?.get(assetKey(asset)) ?? PRICE_SOURCE;
}

export function assetKey(asset) {
  return asset.kind === "token" ? `${asset.chain}:${asset.tokenAddress}` : `${asset.chain}:native:${asset.symbol}`;
}

/** Price fields for a brand-new paper fill. */
export function paperEntryFields({ tradeUsd, asset, priceUsd, now = new Date(), priceSource = PRICE_SOURCE }) {
  const price = positive(priceUsd);
  const estimatedCostUsd = estimatedPaperCostUsd(tradeUsd);
  if (price === null) {
    return {
      pnlUsd: 0,
      entryPriceUsd: null,
      markPriceUsd: null,
      priceSource: "unavailable",
      paperAsset: asset.kind === "token" ? asset.tokenAddress : asset.symbol,
      estimatedCostUsd,
    };
  }
  return {
    pnlUsd: markToMarketPnlUsd({ tradeUsd, entryPriceUsd: price, markPriceUsd: price, estimatedCostUsd }),
    entryPriceUsd: price,
    markPriceUsd: price,
    priceSource,
    paperAsset: asset.kind === "token" ? asset.tokenAddress : asset.symbol,
    estimatedCostUsd,
    markedAt: now.toISOString(),
  };
}

export function isOpenPaperExecution(exec) {
  return exec && exec.mode === "paper" && exec.status === "simulated";
}

/**
 * Mark open paper executions to market. Mutates rows in place.
 * Returns the number of rows whose mark changed.
 */
export async function markPaperExecutions(executions, env, fetchImpl = fetch, now = new Date()) {
  const open = (executions ?? []).filter(isOpenPaperExecution);
  if (!open.length) return 0;
  const apiKey = env?.ALCHEMY_API_KEY;
  const assets = open.map((exec) => paperAssetFor(exec, exec.chain));
  const prices = await fetchPaperPrices(assets, apiKey, fetchImpl);
  let changed = 0;
  open.forEach((exec, i) => {
    const asset = assets[i];
    const price = prices.get(assetKey(asset)) ?? null;
    if (price === null) {
      // Keep the last real mark if we had one; otherwise stay at 0 / unavailable.
      if (!(positive(exec.entryPriceUsd) !== null)) {
        exec.pnlUsd = 0;
        exec.priceSource = "unavailable";
      }
      return;
    }
    if (positive(exec.entryPriceUsd) === null) {
      // Entry price was unavailable at fill time: adopt the first real price as entry.
      exec.entryPriceUsd = price;
    }
    const cost = exec.estimatedCostUsd ?? estimatedPaperCostUsd(exec.tradeUsd);
    exec.estimatedCostUsd = cost;
    exec.markPriceUsd = price;
    exec.priceSource = priceSourceOf(prices, asset);
    exec.markedAt = now.toISOString();
    exec.pnlUsd = markToMarketPnlUsd({
      tradeUsd: exec.tradeUsd,
      entryPriceUsd: exec.entryPriceUsd,
      markPriceUsd: price,
      estimatedCostUsd: cost,
    });
    changed++;
  });
  return changed;
}

export { NATIVE_ADDRESS };

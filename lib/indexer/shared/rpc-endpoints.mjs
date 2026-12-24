/** Shared RPC endpoint selection. API keys stay in env and are never written to config files. */

export const ALCHEMY_CHAIN_SLUG = {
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

/** PAYG Alchemy eth_getLogs succeeded at 200 blocks on Ethereum. */
export const ALCHEMY_GETLOGS_MAX_BLOCKS = 200n;
/** @deprecated Use ALCHEMY_GETLOGS_MAX_BLOCKS. Kept so older imports keep working. */
export const ALCHEMY_FREE_GETLOGS_MAX_BLOCKS = ALCHEMY_GETLOGS_MAX_BLOCKS;

/** Networks that may still be disabled on the current Alchemy app. */
export const ALCHEMY_OPTIONAL_CHAINS = new Set(["unichain", "linea", "avalanche", "scroll"]);

const alchemyDisabledChains = new Set();

export function isAlchemyOptionalChain(chainKey) {
  return ALCHEMY_OPTIONAL_CHAINS.has(chainKey);
}

export function markAlchemyChainDisabled(chainKey) {
  if (isAlchemyOptionalChain(chainKey)) alchemyDisabledChains.add(chainKey);
}

export function isAlchemyChainDisabled(chainKey) {
  return alchemyDisabledChains.has(chainKey);
}

export function clearAlchemyDisabledChains() {
  alchemyDisabledChains.clear();
}

export function noteAlchemyHttpStatus(chainKey, url, status) {
  if (status === 403 && typeof url === "string" && url.includes(".g.alchemy.com/")) {
    markAlchemyChainDisabled(chainKey);
  }
}

export const PUBLIC_SOLANA_RPC = "https://api.mainnet-beta.solana.com";
export const HELIUS_SOLANA_RPC = "https://mainnet.helius-rpc.com";

export const OFFICIAL_EXECUTION_RPC = {
  base: "https://mainnet.base.org",
  arbitrum: "https://arb1.arbitrum.io/rpc",
  optimism: "https://mainnet.optimism.io",
};

const DEAD_RPC_HOSTS = ["polygon-rpc.com", "rpc.ankr.com", "llamarpc.com"];

export function isDeadRpcUrl(url) {
  if (!url || typeof url !== "string") return true;
  return DEAD_RPC_HOSTS.some((host) => url.includes(host));
}

export function alchemyRpcUrl(chainKey, env = {}) {
  if (isAlchemyChainDisabled(chainKey)) return null;
  const apiKey = env.ALCHEMY_API_KEY?.trim();
  const slug = ALCHEMY_CHAIN_SLUG[chainKey];
  if (!apiKey || !slug) return null;
  return `https://${slug}.g.alchemy.com/v2/${apiKey}`;
}

export function heliusSolanaRpcUrl(env = {}) {
  const apiKey = env.HELIUS_API_KEY?.trim();
  if (!apiKey) return null;
  return `${HELIUS_SOLANA_RPC}/?api-key=${encodeURIComponent(apiKey)}`;
}

export function chainstackSolanaRpcUrl(env = {}) {
  const candidates = [
    env.RPC_URL_SOLANA,
    env.CHAINSTACK_SOLANA_RPC_URL,
    env.SOLANA_RPC_URL,
  ];
  for (const url of candidates) {
    const trimmed = url?.trim();
    if (trimmed && !isDeadRpcUrl(trimmed)) return trimmed;
  }
  return null;
}

/** Helius when keyed, then a configured Chainstack node, then public Solana. */
export function solanaRpcUrls(env = {}) {
  const urls = [];
  const helius = heliusSolanaRpcUrl(env);
  const chainstack = chainstackSolanaRpcUrl(env);
  if (helius) urls.push(helius);
  if (chainstack && !urls.includes(chainstack)) urls.push(chainstack);
  if (!urls.includes(PUBLIC_SOLANA_RPC)) urls.push(PUBLIC_SOLANA_RPC);
  return urls;
}

export function uniqueRpcUrls(urls) {
  const seen = new Set();
  const out = [];
  for (const url of urls) {
    if (!url || isDeadRpcUrl(url) || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

export function executionRpcUrls(chainKey, env = {}, configuredUrl, officialFallback) {
  const official = officialFallback ?? OFFICIAL_EXECUTION_RPC[chainKey];
  return uniqueRpcUrls([
    alchemyRpcUrl(chainKey, env),
    configuredUrl,
    official,
  ]);
}

/**
 * Free public RPC endpoints used for plain block-header reads (eth_getBlockByNumber,
 * eth_blockNumber) so those calls do not spend Alchemy compute units.
 * publicnode rejects archive reads without a token only for very old blocks; 180-day
 * history resolved fine on 2026-12-24. Ethereum/Base publicnode are listed after the
 * archive-capable endpoints for that reason.
 */
export const PUBLIC_BLOCK_RPC = {
  ethereum: [
    "https://eth.drpc.org",
    "https://ethereum-rpc.publicnode.com",
  ],
  base: [
    "https://mainnet.base.org",
    "https://base.drpc.org",
    "https://base-rpc.publicnode.com",
  ],
  arbitrum: [
    "https://arb1.arbitrum.io/rpc",
    "https://arbitrum-one-rpc.publicnode.com",
  ],
  polygon: [
    "https://polygon-bor-rpc.publicnode.com",
    "https://polygon.drpc.org",
  ],
  unichain: [
    "https://mainnet.unichain.org",
    "https://unichain.drpc.org",
  ],
  linea: [
    "https://rpc.linea.build",
    "https://linea.drpc.org",
  ],
  optimism: [
    "https://mainnet.optimism.io",
    "https://optimism-rpc.publicnode.com",
  ],
  bsc: [
    "https://bsc-dataseed.binance.org",
    "https://bsc-rpc.publicnode.com",
  ],
  avalanche: [
    "https://api.avax.network/ext/bc/C/rpc",
    "https://avalanche-c-chain-rpc.publicnode.com",
  ],
  scroll: [
    "https://rpc.scroll.io",
    "https://scroll-rpc.publicnode.com",
  ],
};

export function isAlchemyRpcUrl(url) {
  return typeof url === "string" && url.includes(".g.alchemy.com/");
}

/** Chain key for an Alchemy RPC URL such as https://opt-mainnet.g.alchemy.com/v2/... */
export function alchemyChainFromUrl(url) {
  if (!isAlchemyRpcUrl(url)) return null;
  let host;
  try { host = new URL(url).host; } catch { return null; }
  const slug = host.split(".")[0];
  for (const [chainKey, chainSlug] of Object.entries(ALCHEMY_CHAIN_SLUG)) {
    if (chainSlug === slug) return chainKey;
  }
  return null;
}

/**
 * Ordered RPC URLs for block-header reads: a configured non-Alchemy RPC_URL_<CHAIN>
 * first, then free public endpoints, then Alchemy last as a fallback only.
 */
export function blockHeaderRpcUrls(chainKey, env = {}, alchemyFallbackUrl) {
  const configured = env?.[`RPC_URL_${String(chainKey).toUpperCase()}`]?.trim();
  const publicConfigured = configured && !isAlchemyRpcUrl(configured) ? configured : null;
  const urls = uniqueRpcUrls([
    publicConfigured,
    ...(PUBLIC_BLOCK_RPC[chainKey] ?? []),
  ]).filter((url) => !isAlchemyRpcUrl(url));
  const alchemy = alchemyFallbackUrl && isAlchemyRpcUrl(alchemyFallbackUrl)
    ? alchemyFallbackUrl
    : alchemyRpcUrl(chainKey, env ?? {});
  if (alchemy && !urls.includes(alchemy)) urls.push(alchemy);
  return urls;
}

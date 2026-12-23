/** DEX routers for trader discovery (transfers/swaps into router). */
/** Only addresses verified to have bytecode on that chain. */
export const DISCOVERY_ROUTERS = {
  ethereum: [
    "0xE592427A0AEce92De3Edee1F18E0157C05861564",
    "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
    "0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD",
  ],
  base: [
    "0x2626664c2603336E57B271c5C0b26F421741e481",
    "0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43",
    "0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD",
  ],
  arbitrum: [
    "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
    "0xE592427A0AEce92De3Edee1F18E0157C05861564",
    "0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD",
  ],
  polygon: [
    "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
    "0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD",
    "0xa5E0829CaCEd8fFDD4De3c43696c57F7D7A678ff",
  ],
  unichain: [
    "0xD1b797D92d87B688193A2B976eFc8D577D204343",
    "0x73855d06DE49d0fe4A9c42636Ba96c62da12FF9C",
  ],
  linea: [
    "0xDc264714F68d84CF29BC605589405E78bDBE7C9f",
    "0x3921e8cb45B17fC029A0a6dE958330ca4e583390",
    "0xc2a1947d2336b2af74d5813dc9ca6e0c3b3e8a1e",
  ],
  optimism: [
    "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
    "0xE592427A0AEce92De3Edee1F18E0157C05861564",
    "0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD",
  ],
  bsc: [
    "0x13f4EA83D0bd40E75C8222255bc855a974568Dd4",
    "0x10ED43C718714eb63d5aA57B78B54704E256024E",
  ],
  avalanche: [
    "0xE54Ca86531e17Ef3616d22Ca28b0D458b6C89106",
    "0x18556DA13313f3532c54711497A8FedAC273220E",
    "0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD",
  ],
  scroll: [
    "0x88A0E09D40b021c0590cf106b7F87A909B9C508C",
    "0x18b71386418A9FCa5Ae7165E31c385a5130011b6",
  ],
};

/** Discovery looks back this far so wallets come from recent swaps, not ancient router traffic. */
export const DISCOVERY_LOOKBACK_SEC = 7 * 24 * 3600;

/** Dummy contracts that reused canonical Uniswap addresses on Unichain, Linea, and Scroll. */
export const RETIRED_DUMMY_ROUTERS = {
  uniswapV3SwapRouter: "0xE592427A0AEce92De3Edee1F18E0157C05861564",
  swapRouter02: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
  staleUnichainLineaUniversalRouter: "0x66a9893cc07d91d95644aedd05d03f95e1dba8af",
  staleScrollSyncSwapV2: "0xFD541D0e2773a189450A70F06bC7eDd3C1DC9115",
};

/** Previously configured discovery routers that have no contract code. */
export const RETIRED_NO_CODE_ROUTERS = {
  wrongSwapRouter02: "0x68B3465833fB72A70Ecdf485E0E4C7B259FF2A24",
  polygonUnknown: "0xf5b509bB0909a69B278c265d9Db7A4c782518e92",
  universalRouter: "0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD",
  avalancheUnknown1: "0xBBBfd1D42F9F9952b5244697577BE823fabe0202",
  avalancheUnknown2: "0x60ae616A2155EE3d9a68541BAaE4CB6512dD0e4F",
};

/** Etherscan tokentx + txlist fallback when Alchemy Transfers is unavailable. */
export const ETHERSCAN_CHAINS = [
  "ethereum",
  "arbitrum",
  "polygon",
  "unichain",
  "linea",
];
export const ETHERSCAN_DISCOVERY_CHAINS = ETHERSCAN_CHAINS;

/**
 * Alchemy getAssetTransfers — all EVM watch chains enabled on the Alchemy app.
 * Solana stays on Helius: Transfers API returns EAPIs not enabled for SOLANA_MAINNET.
 */
export const ALCHEMY_PRIMARY_CHAINS = [
  "ethereum",
  "base",
  "arbitrum",
  "optimism",
  "polygon",
  "bsc",
  "unichain",
  "linea",
  "avalanche",
  "scroll",
];
export const ALCHEMY_DISCOVERY_CHAINS = ALCHEMY_PRIMARY_CHAINS;

/** RPC log crawl when Alchemy is unavailable. */
export const RPC_PRIMARY_CHAINS = [...ALCHEMY_PRIMARY_CHAINS];

/**
 * Chain expansion tiers — monetization alignment:
 *   Tier A: profit-priority watch chains (Polygon + new AVAX/Scroll liquidity)
 *   Tier B: later expansion (Mantle, zkSync, Mode) — not wired yet
 */
export const CHAIN_EXPANSION_TIER = {
  tierA: ["polygon", "avalanche", "scroll"],
  tierB: ["mantle", "zksync", "mode"],
};

export const WATCH_CHAINS = [
  "ethereum",
  "base",
  "arbitrum",
  "polygon",
  "unichain",
  "linea",
  "optimism",
  "bsc",
  "avalanche",
  "scroll",
];

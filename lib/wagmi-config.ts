import { createConfig, createStorage, http } from "wagmi";
import {
  mainnet,
  base,
  baseSepolia,
  arbitrum,
  optimism,
  avalanche,
  bsc,
  polygon,
  unichain,
  linea,
  scroll,
} from "wagmi/chains";
import { injected, metaMask, walletConnect } from "wagmi/connectors";

// Public client-side Reown / WalletConnect project ID (not a secret).
export const WALLETCONNECT_PROJECT_ID =
  process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID || "3d03addecc75f505f1afbc19bd1e8be8";

export const wagmiConfig = createConfig({
  // All 10 EVM chains in WATCH_CHAINS (plus Base Sepolia for testnet).
  chains: [
    mainnet,
    base,
    baseSepolia,
    arbitrum,
    optimism,
    avalanche,
    bsc,
    polygon,
    unichain,
    linea,
    scroll,
  ],
  connectors: [
    metaMask(),
    injected({ shimDisconnect: true }),
    // The WalletConnect provider (and its QR modal) is loaded lazily, only in the
    // browser when the connector is used, so SSR on Cloudflare Workers is unaffected.
    // Browser only: wagmi runs connector setup() during SSR/prerender, and the
    // WalletConnect provider touches indexedDB, which does not exist on the server.
    ...(typeof window !== "undefined"
      ? [
          walletConnect({
            projectId: WALLETCONNECT_PROJECT_ID,
            showQrModal: true,
            metadata: {
              name: "AlphaMirror",
              description:
                "Identify top crypto wallets and mirror their strategies with your own wallet.",
              url: "https://alphamirror.trade",
              icons: ["https://alphamirror.trade/favicon.ico"],
            },
          }),
        ]
      : []),
  ],
  transports: {
    [mainnet.id]: http(),
    [base.id]: http(),
    [baseSepolia.id]: http(),
    [arbitrum.id]: http(),
    [optimism.id]: http(),
    [avalanche.id]: http(),
    [bsc.id]: http("https://bsc-datasync.bnbchain.org"),
    // polygon-rpc.com is no longer a working public endpoint; use the same public RPC as the indexer.
    [polygon.id]: http("https://polygon-bor-rpc.publicnode.com"),
    [unichain.id]: http(),
    [linea.id]: http(),
    [scroll.id]: http(),
  },
  storage: createStorage({
    storage: typeof window !== "undefined" ? window.localStorage : undefined,
  }),
  ssr: true,
});

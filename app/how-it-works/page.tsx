import type { Metadata } from "next";
import { DisclaimerBanner } from "@/components/DisclaimerBanner";
import { NetworkStatusBanner } from "@/components/NetworkStatusBanner";
import {
  keeperWatchChainsLabel,
  liveExecutionNetworksLabel,
} from "@/lib/network-config";

function buildSteps() {
  const watch = keeperWatchChainsLabel();
  const live = liveExecutionNetworksLabel();

  return [
    {
      title: "We index DEX swaps",
      body: `Across ${watch} we track Uniswap-style swaps and reconstruct closed positions.`,
    },
    {
      title: "We score risk-adjusted ROI",
      body: "ROI divided by max drawdown. Rolling 30d, 90d, and 180d windows. A daily indexer rescans DEX activity; the highest-ranked wallets by risk-adjusted ROI make the leaderboard.",
    },
    {
      title: "We decode the playbook",
      body: "Hold time, chain preference, entry patterns — written for retail users, not quants.",
    },
    {
      title: "You mirror with caps",
      body: "Connect MetaMask, set per-trade and daily limits, choose paper or live mode. Funds stay in your wallet.",
    },
    {
      title: "The keeper records signals (Pro EVM)",
      body: `The keeper watches wallets on ${watch}. Paper mode simulates trades. Live mode uses the configured MirrorRouter on ${live}. On Optimism, MirrorRouterV2 (0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851) is live and executes automated USDC/WETH swaps. The Base and Arbitrum routers currently record signals only until swap-capable routers are deployed on those chains.`,
    },
    {
      title: "Client-signed mirrors (Solana, TRON, XRPL, Ethereum, Avalanche, BSC, Optimism)",
      body: "Separate path where Alpha Mirror builds an unsigned swap and you sign it in your own wallet: Jupiter on Solana (Phantom, Solflare), SunSwap V2 on TRON (TronLink), the XRPL DEX (Crossmark, GemWallet, Xaman), Uniswap V2 on Ethereum, Trader Joe on Avalanche, PancakeSwap on BSC, and Uniswap V3 on OP Mainnet. Solana and BSC pendings appear on the dashboard. You pay only network costs and third-party DEX fees.",
    },
    {
      title: "You stay in control",
      body: "Pause or remove a mirror anytime. Revoke unused allowances separately in your wallet.",
    },
  ];
}

export default function HowItWorksPage() {
  const steps = buildSteps();

  return (
    <div className="mx-auto max-w-3xl space-y-10">
      <div>
        <h1 className="text-3xl font-bold">How it works</h1>
        <p className="mt-3 text-lg text-muted">
          Built for retail traders who want to follow proven on-chain performers without giving up
          custody. Pro EVM mirrors use the configured MirrorRouter on each live network. For client-signed swaps on Solana, TRON, XRPL, Ethereum, Avalanche, BSC, and Optimism, you sign each transaction yourself.
        </p>
      </div>

      <NetworkStatusBanner />

      <ol className="space-y-6">
        {steps.map((step, i) => (
          <li key={step.title} className="flex gap-4">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-accent/20 text-sm font-semibold text-accent">
              {i + 1}
            </span>
            <div>
              <h3 className="font-semibold">{step.title}</h3>
              <p className="mt-1 text-sm text-muted">{step.body}</p>
            </div>
          </li>
        ))}
      </ol>

      <div className="rounded-lg border border-border bg-surface p-4 text-sm">
        <p className="font-medium">Client-signed mirrors on Solana, TRON, XRPL, Ethereum, Avalanche, BSC &amp; Optimism</p>
        <p className="mt-1 text-muted">
          In addition to configured Pro mirrors, you can copy wallets by signing swaps yourself. When tracked Solana wallets trade (Helius webhooks), or BSC wallets trade on Pancake, pendings surface on your dashboard, and you sign a direct Jupiter or Pancake swap in your wallet. TRON (TronLink + SunSwap V2), XRPL (Crossmark, GemWallet, Xaman), Ethereum (Uniswap V2), Avalanche (Trader Joe), and Optimism (Uniswap V3) wallets can be copied from their copy pages. Alpha Mirror charges no per-trade platform fee on these swaps; you pay only network costs (gas, priority fees, Sender tips, TRON Energy/Bandwidth) and third-party DEX fees. See the guide on the dashboard or live mirror setup for details.
        </p>
      </div>

      <DisclaimerBanner />
    </div>
  );
}
export const metadata: Metadata = {
  title: "How it works",
  description: "How Alpha Mirror ranks wallets and how client-signed and Pro automated mirroring work.",
};

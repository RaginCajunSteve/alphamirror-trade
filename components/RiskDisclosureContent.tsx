import Link from "next/link";
import { LegalDocument } from "@/components/LegalDocument";

export function RiskDisclosureContent() {
  return (
    <LegalDocument
      title="Risk Disclosure & Methodology"
      intro={
        <p>
          Alpha Mirror is a software and analytics interface, not financial advice. Trading crypto
          assets and copying other wallets is highly risky and can result in the loss of all funds
          involved. Only trade amounts you can afford to lose entirely.
        </p>
      }
    >
      <section>
        <h2>1. Transactions are irreversible</h2>
        <p>
          Blockchain transactions cannot be reversed once confirmed. If you sign a transaction, send
          funds to the wrong address, or interact with a malicious token or contract, the loss is
          usually permanent.
        </p>
      </section>

      <section>
        <h2>2. Network costs apply even to failed transactions</h2>
        <ul>
          <li>Gas and priority fees on EVM networks and Solana, Helius Sender tips on Solana, and TRON Energy and Bandwidth (burned as TRX when not available) are charged by the network.</li>
          <li>These costs can be spent even when a swap fails or reverts, for example because of slippage limits, low liquidity, or token restrictions.</li>
        </ul>
      </section>

      <section>
        <h2>3. Slippage, price impact, and MEV</h2>
        <ul>
          <li>Quoted prices can change before a transaction confirms. Low liquidity and large trades can cause significant price impact.</li>
          <li>“MEV Protect” on Solana routes transactions through Helius Sender on a <strong>best-effort</strong> basis. It does not guarantee protection from sandwich attacks, front-running, or other maximal extractable value (MEV).</li>
        </ul>
      </section>

      <section>
        <h2>4. Third-party DEXes, tokens, wallets, and infrastructure</h2>
        <ul>
          <li>Swaps are executed by third-party decentralized exchanges and aggregators, such as Jupiter, DFlow, SunSwap, Uniswap V2, Trader Joe, and PancakeSwap, which may charge their own fees and have their own risks.</li>
          <li>Smart contracts can contain bugs or be exploited. Tokens can be illiquid, frozen, taxed, or designed as scams or honeypots by their issuers.</li>
          <li>Wallet software, RPC nodes, and data providers can fail, lag, or return incomplete data.</li>
        </ul>
      </section>

      <section>
        <h2>5. Copy trading and automated mirroring</h2>
        <ul>
          <li>A wallet’s past results do not predict future results. Copied trades may execute later and at worse prices than the tracked wallet’s trades.</li>
          <li>Client-signed swaps (Solana, TRON, XRPL, Ethereum, Avalanche, BSC, Optimism) are signed by you in your own wallet.</li>
          <li>Pro EVM mirrors use the configured MirrorRouter. On Optimism, MirrorRouterV2 (0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851) is live and can execute automated USDC/WETH swaps through allowlisted Uniswap V3 routers. The Base and Arbitrum routers currently record signals only and cannot spend USDC or execute swaps until swap-capable routers are deployed on those chains. Keeper transactions may fail or be delayed. Setup can request a USDC approval, which you can revoke in your wallet.</li>
          <li>Paper mirroring is simulated and does not reflect real execution, slippage, or fees.</li>
        </ul>
      </section>

      <section>
        <h2>6. Leaderboard and analytics methodology</h2>
        <ul>
          <li>Rankings are <strong>estimates based on historical on-chain activity</strong>. They score wallets by risk-adjusted ROI (ROI divided by maximum drawdown) over rolling windows and apply minimum trade-count, volume, and positive-ROI filters.</li>
          <li>The combined leaderboard uses chain-weighting and per-chain quotas so that wallets from different chains are represented. Rankings are therefore not a pure, chain-neutral ordering.</li>
          <li>Results are subject to <strong>survivorship bias</strong>: wallets that stopped trading or lost funds may drop out of the data.</li>
          <li>Indexing can be delayed, and some wallets only have one observed snapshot, so the 30-day, 90-day, and 180-day figures may be identical when separate window data is not available.</li>
          <li>USD pricing can be incomplete or estimated, especially for thinly traded tokens and XRPL or TRON pairs.</li>
          <li>For some XRPL and TRON wallets, the trade count comes from observed DEX activity rather than an EVM RPC swap scan.</li>
        </ul>
        <p>
          See also the <Link href="/terms">Terms of Service</Link>.
        </p>
      </section>
    </LegalDocument>
  );
}

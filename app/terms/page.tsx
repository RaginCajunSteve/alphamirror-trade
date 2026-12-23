import type { Metadata } from "next";
import Link from "next/link";
import { LegalDocument } from "@/components/LegalDocument";

export const metadata: Metadata = {
  title: "Terms of Service",
  description:
    "Terms of Service for Alpha Mirror, a non-custodial on-chain analytics and copy-trading software interface operated by Lightning Communications.",
};

export default function TermsPage() {
  return (
    <LegalDocument
      title="Terms of Service"
      intro={
        <p>
          These Terms of Service (the “Terms”) govern your access to and use of alphamirror.trade and
          related software (the “Service”), operated by Alpha Mirror, operated by Lightning
          Communications (“Alpha Mirror”, “we”, “us”). By accessing the Service, connecting a wallet,
          signing a transaction, or subscribing, you agree to these Terms, our{" "}
          <Link href="/privacy">Privacy Policy</Link>, <Link href="/risk">Risk Disclosure</Link>, and{" "}
          <Link href="/refund">Billing, Auto-Renewal &amp; Cancellation Policy</Link>. If you do not
          agree, do not use the Service.
        </p>
      }
    >
      <section>
        <h2>1. What Alpha Mirror is (and is not)</h2>
        <p>
          Alpha Mirror is a software and analytics interface. It displays historical on-chain data,
          rankings, and strategy summaries, and helps you prepare transactions that you review and
          sign in your own wallet, or configure automated mirrors as described below.
        </p>
        <ul>
          <li>Alpha Mirror is <strong>not</strong> a broker-dealer, investment adviser, commodity trading adviser, commodity pool operator, money transmitter, money services business, exchange, or custodian.</li>
          <li>Alpha Mirror does not hold your private keys or take custody of your funds, and owes you no fiduciary duty.</li>
          <li>Nothing on the Service is financial, investment, trading, tax, accounting, or legal advice, or a recommendation or solicitation to buy or sell any asset.</li>
          <li>Rankings and playbooks describe past on-chain activity only. Past performance does not guarantee future results.</li>
        </ul>
      </section>

      <section>
        <h2>2. Eligibility</h2>
        <p>
          You must be at least 18 years old and able to form a binding contract to use the Service.
          You may not use the Service if you are located in, ordinarily resident in, or a citizen of a
          jurisdiction subject to comprehensive sanctions, or if you are listed on any sanctions list
          maintained by the U.S. Office of Foreign Assets Control (OFAC) or any other applicable
          authority. You may not use the Service where doing so would violate applicable law, and you
          are responsible for complying with the laws that apply to you, including tax obligations.
        </p>
      </section>

      <section>
        <h2>3. Non-custodial, client-signed swaps</h2>
        <p>
          On Solana, TRON, the XRP Ledger (XRPL), Ethereum, Avalanche, and BSC, Alpha Mirror prepares
          unsigned swap transactions that are sent to third-party decentralized exchanges or
          aggregators (for example Jupiter, SunSwap V2, the XRPL DEX, Uniswap V2, Trader Joe, and
          PancakeSwap). <strong>You review and sign every transaction in your own wallet</strong>{" "}
          (for example Phantom, Solflare, TronLink, Crossmark, GemWallet, Xaman, or MetaMask). Alpha
          Mirror never receives your private keys and cannot move your funds on these paths.
        </p>
      </section>

      <section>
        <h2>4. Pro automated EVM mirroring</h2>
        <p>
          Pro subscribers may enable automated live mirroring on supported EVM networks (currently
          Base, Arbitrum, and Optimism, where a MirrorRouter contract is deployed). To do this you
          grant the <strong>MirrorRouter</strong> smart contract a USDC token allowance and set
          on-chain caps. When a tracked wallet trades, an Alpha Mirror <strong>keeper wallet</strong>{" "}
          may submit a scaled trade on your behalf within those caps, without asking you to sign each
          trade.
        </p>
        <ul>
          <li>This is delegated execution. It differs from client-signed swaps because individual trades are not signed by you.</li>
          <li>You accept smart-contract risk (bugs, exploits, unexpected behavior of MirrorRouter or the DEXes it uses) and keeper risk (downtime, delays, failed or mis-ordered transactions, RPC or infrastructure failures).</li>
          <li>You can stop automated execution by pausing or removing the mirror and by revoking the USDC allowance for MirrorRouter in your wallet.</li>
          <li>Allowances remain in place until you revoke them, even if you cancel Pro.</li>
        </ul>
      </section>

      <section>
        <h2>5. Fees</h2>
        <ul>
          <li><strong>Pro subscription:</strong> $29 per month, billed by Stripe, renewing automatically until cancelled. See the <Link href="/refund">Billing, Auto-Renewal &amp; Cancellation Policy</Link>.</li>
          <li><strong>Platform fee:</strong> Alpha Mirror does <strong>not currently collect</strong> a per-trade platform fee. The MirrorRouter contract contains no fee-collection logic, and no fee is deducted from client-signed swaps. If a per-trade platform fee is introduced, we will update these Terms and the pricing page before it applies.</li>
          <li><strong>Network and third-party costs:</strong> You pay blockchain network costs (gas, priority fees, Helius Sender tips, TRON Energy and Bandwidth) and any fees charged by third-party DEXes, aggregators, or token issuers. These costs can apply even when a transaction fails or reverts.</li>
        </ul>
      </section>

      <section>
        <h2>6. Assumption of risk</h2>
        <p>
          Using blockchain networks and copying other traders involves substantial risk, including the
          loss of all funds involved. Please read the <Link href="/risk">Risk Disclosure &amp; Methodology</Link>,
          which is part of these Terms. You are solely responsible for every transaction you sign or
          authorize and for your mirror settings.
        </p>
      </section>

      <section>
        <h2>7. Acceptable use</h2>
        <p>You agree not to:</p>
        <ul>
          <li>use the Service for unlawful activity, including money laundering, fraud, market manipulation, or sanctions evasion;</li>
          <li>interfere with, overload, scrape at abusive rates, or attempt to gain unauthorized access to the Service or its infrastructure;</li>
          <li>misrepresent your affiliation with Alpha Mirror or use the Service to mislead others.</li>
        </ul>
      </section>

      <section>
        <h2>8. Third-party services</h2>
        <p>
          The Service relies on third parties, including wallets, DEXes and aggregators, RPC and data
          providers, WalletConnect/Reown, Cloudflare, and Stripe. Their own terms and privacy policies
          apply to their services. Alpha Mirror does not control and is not responsible for third-party
          services, smart contracts, or tokens.
        </p>
      </section>

      <section>
        <h2>9. Intellectual property</h2>
        <p>
          The Service, including its software, design, and content, is owned by Alpha Mirror or its
          licensors. You may use it only as permitted by these Terms. Public blockchain data belongs to
          no one and is displayed as-is.
        </p>
      </section>

      <section>
        <h2>10. Disclaimer of warranties</h2>
        <p>
          THE SERVICE IS PROVIDED “AS IS” AND “AS AVAILABLE”, WITHOUT WARRANTIES OF ANY KIND, EXPRESS
          OR IMPLIED, INCLUDING MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE,
          NON-INFRINGEMENT, ACCURACY, OR UNINTERRUPTED OR ERROR-FREE OPERATION. WE DO NOT WARRANT THAT
          ANY DATA, RANKING, QUOTE, OR SIMULATION IS ACCURATE OR COMPLETE, OR THAT ANY TRANSACTION WILL
          BE EXECUTED, CONFIRMED, OR PROFITABLE.
        </p>
      </section>

      <section>
        <h2>11. Limitation of liability</h2>
        <p>
          TO THE MAXIMUM EXTENT PERMITTED BY LAW, ALPHA MIRROR AND LIGHTNING COMMUNICATIONS WILL NOT BE
          LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, EXEMPLARY, OR PUNITIVE DAMAGES,
          OR FOR ANY LOSS OF PROFITS, FUNDS, TOKENS, DATA, OR GOODWILL, ARISING FROM OR RELATED TO THE
          SERVICE, ANY TRANSACTION, SMART CONTRACT, KEEPER ACTION, OR THIRD-PARTY SERVICE. OUR TOTAL
          LIABILITY FOR ALL CLAIMS RELATING TO THE SERVICE WILL NOT EXCEED THE GREATER OF THE AMOUNT
          YOU PAID US IN THE TWELVE (12) MONTHS BEFORE THE CLAIM OR ONE HUNDRED U.S. DOLLARS (US $100).
          SOME JURISDICTIONS DO NOT ALLOW CERTAIN LIMITATIONS, SO SOME OF THESE LIMITATIONS MAY NOT
          APPLY TO YOU.
        </p>
      </section>

      <section>
        <h2>12. Indemnification</h2>
        <p>
          You agree to indemnify and hold harmless Alpha Mirror and Lightning Communications from any
          claims, losses, liabilities, and expenses (including reasonable attorneys’ fees) arising from
          your use of the Service, your transactions, or your violation of these Terms or applicable law.
        </p>
      </section>

      <section>
        <h2>13. Dispute resolution: binding arbitration and class-action waiver</h2>
        <p>
          Please read this section carefully. It affects your legal rights.
        </p>
        <ul>
          <li><strong>Informal resolution first:</strong> Before starting arbitration, you agree to email support@alphamirror.trade with a description of the dispute and allow 30 days to resolve it informally.</li>
          <li><strong>Binding arbitration:</strong> Any dispute arising out of or relating to these Terms or the Service that is not resolved informally will be resolved by binding individual arbitration administered by the American Arbitration Association under its Consumer Arbitration Rules, rather than in court, except that either party may bring an individual claim in small-claims court.</li>
          <li><strong>Class-action waiver:</strong> Disputes will be resolved only on an individual basis. You and Alpha Mirror waive any right to participate in a class, collective, or representative action.</li>
          <li><strong>30-day opt-out:</strong> You may opt out of this arbitration agreement by emailing support@alphamirror.trade within 30 days of first accepting these Terms, with the subject “Arbitration Opt-Out” and the wallet address or email you use with the Service.</li>
        </ul>
      </section>

      <section>
        <h2>14. Governing law</h2>
        <p>
          These Terms are governed by the laws of the Commonwealth of Virginia, USA, without regard to
          conflict-of-law rules, and by applicable U.S. federal law including the Federal Arbitration
          Act. Subject to Section 13, courts located in Virginia have exclusive jurisdiction over any
          dispute not subject to arbitration.
        </p>
      </section>

      <section>
        <h2>15. Suspension and termination</h2>
        <p>
          We may suspend or restrict access to the Service if we reasonably believe you have violated
          these Terms or the law, or to protect the Service or its users. You may stop using the Service
          at any time. Because transactions occur on public blockchains, termination does not reverse
          any transaction, and you must revoke any token allowances yourself.
        </p>
      </section>

      <section>
        <h2>16. Changes to these Terms</h2>
        <p>
          We may update these Terms from time to time. The “Last updated” date above shows the latest
          version. Material changes will be posted on this page. Continued use of the Service after
          changes take effect means you accept the updated Terms.
        </p>
      </section>

      <section>
        <h2>17. Contact</h2>
        <p>
          Alpha Mirror, operated by Lightning Communications. General and legal questions:{" "}
          <a href="mailto:support@alphamirror.trade">support@alphamirror.trade</a>. Billing questions:{" "}
          <a href="mailto:billing@alphamirror.trade">billing@alphamirror.trade</a>.
        </p>
      </section>
    </LegalDocument>
  );
}

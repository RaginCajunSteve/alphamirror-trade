import type { Metadata } from "next";
import Link from "next/link";
import { LegalDocument } from "@/components/LegalDocument";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description:
    "How Alpha Mirror collects, uses, shares, and retains information, including wallet addresses, cookies, support chat, billing, and third-party providers.",
};

export default function PrivacyPage() {
  return (
    <LegalDocument
      title="Privacy Policy"
      intro={
        <p>
          This Privacy Policy explains how Alpha Mirror, operated by Lightning Communications
          (“Alpha Mirror”, “we”, “us”), handles information when you use alphamirror.trade (the
          “Service”). We do not require an account with a name or password; the Service is used with
          a public blockchain wallet address.
        </p>
      }
    >
      <section>
        <h2>1. Information we collect or process</h2>
        <ul>
          <li><strong>Wallet addresses and signatures:</strong> When you connect a wallet, we process your public wallet address. To sign in, your wallet signs a message; we verify the signature and never receive your private keys.</li>
          <li><strong>Session cookie:</strong> After sign-in we set an <code>am_session</code> HttpOnly cookie that keeps you signed in for up to 24 hours.</li>
          <li><strong>Browser storage:</strong> Wallet connection libraries (wagmi and WalletConnect/Reown) store connection state in your browser’s localStorage or IndexedDB so your wallet stays connected.</li>
          <li><strong>Feedback:</strong> Feedback you submit (category, message, page, and your wallet address if connected) is stored in our Cloudflare KV storage and may create a support case.</li>
          <li><strong>AI support chat:</strong> Messages you send to the support chat are processed by a Cloudflare Durable Object (SupportAgent) using Cloudflare Workers AI to generate replies, and conversation state may be retained by that service.</li>
          <li><strong>Email:</strong> Emails you send to our support, hello, or billing addresses are processed by Cloudflare Email and forwarded to our team’s mailbox so we can respond.</li>
          <li><strong>Billing:</strong> Pro payments are handled by Stripe. Stripe collects your payment card details, billing email, and billing address. We receive your subscription status, Stripe customer and subscription identifiers, and the wallet address linked to the subscription, but not your full card number.</li>
          <li><strong>Security checks:</strong> Cloudflare Turnstile is used on feedback, checkout, and similar forms to prevent abuse, and may process device and browser signals.</li>
          <li><strong>Technical data:</strong> Like most websites, our hosting provider Cloudflare processes IP addresses, request logs, and basic device/browser information to deliver and secure the Service.</li>
        </ul>
      </section>

      <section>
        <h2>2. Third-party blockchain and data providers</h2>
        <p>
          To show wallet data, quotes, and to broadcast transactions you sign, the Service and your
          browser may send wallet addresses, transaction data, and IP addresses to third-party RPC
          and data providers, including Helius (Solana), TronGrid and PublicNode (TRON), PublicNode
          and other public RPC endpoints, Alchemy, public XRPL nodes, DEX aggregators such as
          Jupiter, and WalletConnect/Reown for wallet connections. Their privacy policies govern
          their processing.
        </p>
      </section>

      <section>
        <h2>3. Public blockchain data</h2>
        <p>
          Blockchains are public and permanent. Wallet addresses, transactions, and balances are
          publicly visible and cannot be deleted or changed by Alpha Mirror. Rankings and analytics
          on the Service are derived from this public data.
        </p>
      </section>

      <section>
        <h2>4. How we use information</h2>
        <ul>
          <li>to provide, operate, and secure the Service, including sign-in, mirroring, and dashboards;</li>
          <li>to process subscriptions and provide billing support;</li>
          <li>to answer support requests, feedback, and chat messages;</li>
          <li>to prevent abuse, fraud, and security incidents;</li>
          <li>to comply with legal obligations and enforce our <Link href="/terms">Terms of Service</Link>.</li>
        </ul>
        <p>We do not sell your personal information, and we do not use it for targeted advertising.</p>
      </section>

      <section>
        <h2>5. How we share information</h2>
        <p>
          We share information with service providers that help us run the Service (including
          Cloudflare, Stripe, and the RPC/data providers listed above), when required by law or to
          protect rights and safety, or as part of a business transfer. Service providers may process
          information in the United States and other countries.
        </p>
      </section>

      <section>
        <h2>6. Retention and security</h2>
        <p>
          The session cookie expires after 24 hours. Feedback, support cases, chat records, and
          billing records are kept as long as reasonably needed to operate the Service, handle
          disputes, and meet legal, tax, and accounting requirements. We use HTTPS, HttpOnly cookies,
          signed sessions, and access controls, but no system is completely secure.
        </p>
      </section>

      <section>
        <h2>7. Your privacy rights</h2>
        <p>
          Depending on where you live, you may have rights to access, correct, delete, or obtain a
          copy of personal information we hold about you, and to opt out of certain processing.
        </p>
        <ul>
          <li><strong>Virginia (VCDPA):</strong> Virginia residents may request to confirm processing, access, correct, delete, or obtain a portable copy of their personal data, and may appeal a denied request.</li>
          <li><strong>California (CCPA/CPRA):</strong> California residents may request to know, access, correct, or delete personal information, and will not be discriminated against for exercising these rights. We do not sell or share personal information as those laws define those terms.</li>
          <li><strong>EEA/UK (GDPR):</strong> Where the GDPR applies, we process personal data to perform our contract with you, for our legitimate interests in operating and securing the Service, with your consent where required, or to comply with legal obligations. You may also lodge a complaint with your local supervisory authority.</li>
        </ul>
        <p>
          To make a request, email <a href="mailto:support@alphamirror.trade">support@alphamirror.trade</a>{" "}
          and include the wallet address or email connected to your request. We may need to verify
          that the request comes from you, for example by asking you to sign a message with your
          wallet. These rights cannot be used to delete public blockchain records.
        </p>
      </section>

      <section>
        <h2>8. Children</h2>
        <p>The Service is not directed to anyone under 18, and we do not knowingly collect their personal information.</p>
      </section>

      <section>
        <h2>9. Changes and contact</h2>
        <p>
          We may update this Policy and will post the new version here with an updated date. Questions
          or requests: <a href="mailto:support@alphamirror.trade">support@alphamirror.trade</a>.
        </p>
      </section>
    </LegalDocument>
  );
}

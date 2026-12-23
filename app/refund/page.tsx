import type { Metadata } from "next";
import Link from "next/link";
import { LegalDocument } from "@/components/LegalDocument";

export const metadata: Metadata = {
  title: "Billing, Auto-Renewal & Cancellation Policy",
  description:
    "Alpha Mirror Pro is $29/month, renews automatically through Stripe until cancelled. How to cancel, and our refund policy.",
};

export default function RefundPage() {
  return (
    <LegalDocument
      title="Billing, Auto-Renewal & Cancellation Policy"
      intro={<p>This policy applies to the Alpha Mirror Pro subscription.</p>}
    >
      <section>
        <h2>1. Price and automatic renewal</h2>
        <p>
          Pro costs <strong>$29 per month</strong> (plus any applicable taxes) and is billed by Stripe
          to the payment method you provide. <strong>Your subscription renews automatically every
          month</strong> and your payment method is charged at the start of each billing period until
          you cancel.
        </p>
      </section>

      <section>
        <h2>2. How to cancel</h2>
        <ul>
          <li>Cancel anytime in the Stripe Customer Portal, using the link in your Stripe receipt email; or</li>
          <li>Email <a href="mailto:billing@alphamirror.trade">billing@alphamirror.trade</a> from the email used at checkout and ask us to cancel.</li>
        </ul>
        <p>
          After you cancel, Pro access continues until the end of the current billing period, and you
          will not be charged again. Cancelling does not revoke token allowances you granted to
          MirrorRouter; revoke those in your wallet if you want to stop automated mirroring.
        </p>
      </section>

      <section>
        <h2>3. Refunds</h2>
        <p>
          Subscription payments are non-refundable, and we do not provide refunds or credits for
          partial months, except where required by law or if we verify a billing error (for example a
          duplicate charge). To report a billing error, email{" "}
          <a href="mailto:billing@alphamirror.trade">billing@alphamirror.trade</a> with your receipt.
        </p>
      </section>

      <section>
        <h2>4. Price changes</h2>
        <p>
          If we change the Pro price, we will give notice before the change applies to your renewal.
          Alpha Mirror does not currently collect a per-trade platform fee; see the{" "}
          <Link href="/terms">Terms of Service</Link>.
        </p>
      </section>

      <section>
        <h2>5. Contact</h2>
        <p>
          Billing questions, receipts, and invoices:{" "}
          <a href="mailto:billing@alphamirror.trade">billing@alphamirror.trade</a>.
        </p>
      </section>
    </LegalDocument>
  );
}

import { BILLING_EMAIL } from "@/lib/billing";
import { plans } from "@/lib/pricing";
import type { PlanId } from "@/lib/types";
import { DisclaimerBanner } from "@/components/DisclaimerBanner";
import { liveExecutionNetworksLabel } from "@/lib/network-config";
import { LegalNotice } from "@/components/LegalNotice";
import Link from "next/link";
import { PricingCheckoutNotice, PricingPlanAction } from "@/components/PricingActions";
import { PricingPassActions } from "@/components/PricingPassActions";
import { enabledProPasses } from "@/lib/pro-passes";

// Server-rendered so the plan cards are in the initial HTML. Previously the whole page was a
// client component behind a useSearchParams Suspense boundary, so the server sent only a
// "Loading pricing..." placeholder that was swapped for the real content after hydration,
// causing a large layout shift (CLS ~0.72 desktop / ~0.26 mobile).
export default function PricingPage() {
  // Server-side flags: a pass option is only rendered when its Stripe price ID is configured.
  const passes = enabledProPasses();
  const anyPass = passes.pass_30d || passes.pass_365d;
  return (
    <div className="space-y-10">
      <div className="text-center">
        <h1 className="text-3xl font-bold">Pricing</h1>
        <p className="mt-3 text-muted max-w-xl mx-auto">
          Paper mirroring is free forever. Pro unlocks on-chain signal recording on{" "}
          {liveExecutionNetworksLabel()} — $29/mo via Stripe, renewing monthly until you cancel. No
          per-trade platform fee is currently charged. Client-signed swaps pay only network costs and
          third-party DEX fees.
        </p>
      </div>

      <PricingCheckoutNotice />

      <div className="grid gap-6 md:grid-cols-2 max-w-3xl mx-auto">
        {(["free", "pro"] as PlanId[]).map((id) => {
          const plan = plans[id];
          return (
            <div
              key={id}
              className={`rounded-2xl border p-6 ${
                id === "pro" ? "border-accent/40 bg-accent/5" : "border-border bg-surface"
              }`}
            >
              <div className="flex items-baseline justify-between">
                <h2 className="text-xl font-semibold">{plan.name}</h2>
                <p className="text-2xl font-bold">
                  {plan.priceUsdMonthly === 0 ? "Free" : `$${plan.priceUsdMonthly}/mo`}
                </p>
              </div>
              <ul className="mt-4 space-y-2 text-sm text-muted">
                {plan.features.map((f) => (
                  <li key={f}>· {f}</li>
                ))}
              </ul>
              <PricingPlanAction plan={id} />
              {id === "pro" && <PricingPassActions passes={passes} />}
              {id === "pro" && (
                <div className="mt-4 space-y-2 rounded-lg border border-border bg-surface-2 p-3">
                  <p className="text-xs text-muted">
                    <strong className="text-foreground">Auto-renewal:</strong> The $29/month Pro
                    subscription renews automatically each month until you cancel. Cancel anytime in the Stripe
                    Customer Portal (link in your receipt email) or by emailing{" "}
                    <a href={`mailto:${BILLING_EMAIL}`} className="text-accent underline">{BILLING_EMAIL}</a>.
                    Access continues to the end of the current billing period. No partial-month refunds
                    except where required by law or for a verified billing error.{" "}
                    <Link href="/refund" className="text-accent underline">Billing &amp; cancellation policy</Link>
                  </p>
                  {anyPass && (
                    <p className="text-xs text-muted">
                      <strong className="text-foreground">One-time passes:</strong> a Pro pass is a
                      single payment for a fixed period and does not renew. Pass access ends when the
                      pass expires unless you buy another pass or subscribe.
                    </p>
                  )}
                  <LegalNotice action="subscribing" />
                </div>
              )}
            </div>
          );
        })}
      </div>

      <p className="text-center text-sm text-muted">
        Billing, receipts &amp; invoices:{" "}
        <a href={`mailto:${BILLING_EMAIL}`} className="text-accent hover:underline">
          {BILLING_EMAIL}
        </a>
      </p>

      <DisclaimerBanner compact />
    </div>
  );
}

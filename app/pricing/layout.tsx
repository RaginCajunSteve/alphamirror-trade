import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Pricing — Free paper mirroring & Pro ($29/month)",
  description:
    "Paper mirroring is free. Pro is $29/month via Stripe and renews automatically each month until cancelled.",
  alternates: { canonical: "/pricing" },
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}

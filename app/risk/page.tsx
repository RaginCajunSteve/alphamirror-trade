import type { Metadata } from "next";
import { RiskDisclosureContent } from "@/components/RiskDisclosureContent";

export const metadata: Metadata = {
  title: "Risk Disclosure & Methodology",
  description:
    "Risks of on-chain trading and copy trading on Alpha Mirror, and how leaderboard rankings and wallet analytics are calculated.",
};

export default function RiskPage() {
  return <RiskDisclosureContent />;
}

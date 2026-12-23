import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Leaderboard — Historical on-chain wallet rankings",
  description:
    "Wallets ranked by historical risk-adjusted ROI across Solana, TRON, XRPL, and EVM chains. Estimates only; past performance does not guarantee future results.",
  alternates: { canonical: "/leaderboard" },
};

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}

import type { Metadata } from "next";
import { leaderboardMetadata } from "@/lib/share";

// Layouts do not receive searchParams; the card is the multi-chain leaderboard card.
export const metadata: Metadata = leaderboardMetadata();

export default function Layout({ children }: { children: React.ReactNode }) {
  return children;
}

import type { Metadata } from "next";
import { Suspense } from "react";
import { Geist, Geist_Mono } from "next/font/google";
import { Providers } from "@/components/Providers";
import { Header } from "@/components/Header";
import { MaintenanceBanner } from "@/components/MaintenanceBanner";
import { FeedbackWidget } from "@/components/FeedbackWidget";
import { SupportChatWidget } from "@/components/SupportChatWidget";
import { NavigationProgress } from "@/components/NavigationProgress";
import { Footer } from "@/components/Footer";
import { DialogNameFix } from "@/components/DialogNameFix";
import { ReferralCapture } from "@/components/ReferralCapture";
import { socialMetadata } from "@/lib/share";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  metadataBase: new URL("https://alphamirror.trade"),
  title: {
    default: "Alpha Mirror — Non-custodial on-chain wallet rankings",
    template: "%s · Alpha Mirror",
  },
  description:
    "Explore historically top-ranked crypto wallets by risk-adjusted ROI and mirror their strategies from your own wallet. Not financial advice.",
  alternates: { canonical: "/" },
  ...socialMetadata({
    title: "Alpha Mirror — Non-custodial on-chain wallet rankings",
    description:
      "Explore historically top-ranked crypto wallets by risk-adjusted ROI and mirror their strategies from your own wallet. Not financial advice.",
    path: "/",
    imagePath: "/api/og?type=site",
    imageAlt: "Alpha Mirror — non-custodial on-chain wallet rankings",
  }),
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body className={`${geistSans.variable} ${geistMono.variable} min-w-0 antialiased`}>
        <Suspense fallback={null}>
          <NavigationProgress />
        </Suspense>
        <Suspense fallback={null}>
          <ReferralCapture />
        </Suspense>
        <Providers>
          <MaintenanceBanner />
          <Header />
          <main className="mx-auto w-full min-w-0 max-w-6xl px-4 py-8">{children}</main>
          <SupportChatWidget />
          <FeedbackWidget />
          <Footer />
          <DialogNameFix />
        </Providers>
      </body>
    </html>
  );
}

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

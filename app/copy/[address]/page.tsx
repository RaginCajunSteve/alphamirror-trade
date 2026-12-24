import Link from "next/link";
import { DisclaimerBanner } from "@/components/DisclaimerBanner";
import { LegalNotice } from "@/components/LegalNotice";
import { notFound } from "next/navigation";
import fs from "fs";
import path from "path";
import { LiveMirrorGuide } from "@/components/LiveMirrorGuide";
import { MirrorConfigForm } from "@/components/MirrorConfigForm";
import { SolanaCopyPanel } from "@/components/SolanaCopyPanel";
import { XrplCopyPanel } from "@/components/XrplCopyPanel";
import { StellarCopyPanel } from "@/components/StellarCopyPanel";
import { EvmDirectDexPanel } from "@/components/EvmDirectDexPanel";
import { TronDirectDexPanel } from "@/components/TronDirectDexPanel";
import { isDirectDexChain, type DirectDexChain } from "@/lib/lowest-cost/evm-direct-dex";
import { getWalletBasicFromIndexer } from "@/lib/indexer/leaderboard";
import { findBinanceBscWallet } from "@/lib/indexer/binance-bsc-leaderboard";
import { getDataContext } from "@/lib/data-adapter";
import { formatAddress } from "@/lib/scoring";
import { detectAddressChain, isSolanaAddress, isStellarAddress, isTronAddress, isXrplAddress } from "@/lib/validation";
import type { Metadata } from "next";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ address: string }>;
}): Promise<Metadata> {
  const { address } = await params;
  if (!detectAddressChain(address)) notFound();
  return {
    title: `Copy ${formatAddress(address)}`,
    alternates: { canonical: `/copy/${address}` },
  };
}

export async function generateStaticParams() {
  try {
    const dataDir = path.join(process.cwd(), "data");
    const eliteRaw = JSON.parse(fs.readFileSync(path.join(dataDir, "leaderboard-elite.json"), "utf8"));
    const candsRaw = JSON.parse(fs.readFileSync(path.join(dataDir, "leaderboard-candidates.json"), "utf8"));

    const eliteAddrs = (eliteRaw.wallets || eliteRaw || []).map((w: { address?: string }) => w.address).filter(Boolean) as string[];
    const candAddrs = (candsRaw.wallets || candsRaw || []).slice(0, 20).map((w: { address?: string }) => w.address).filter(Boolean) as string[];

    const all = Array.from(new Set([...eliteAddrs, ...candAddrs]));
    return all.map((address) => ({ address }));
  } catch {
    return [];
  }
}

export default async function CopyWalletPage({
  params,
}: {
  params: Promise<{ address: string }>;
}) {
  const { address } = await params;
  if (!detectAddressChain(address)) notFound();

  if (isStellarAddress(address)) {
    return (
      <>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-sm text-muted">Copy Stellar wallet</p>
            <h1 className="mt-1 font-mono text-2xl font-bold">{formatAddress(address)}</h1>
            <p className="mt-1 break-all font-mono text-xs text-muted">{address}</p>
          </div>
          <Link
            href={"/wallet/" + address}
            className="rounded-xl border border-border px-4 py-2 text-sm text-muted hover:text-foreground"
          >
            ← Back to wallet
          </Link>
        </div>
        <StellarCopyPanel alphaAddress={address} />
      </div>
      <LegalNotice action="connecting your wallet or signing a transaction" />
      <DisclaimerBanner compact />
    </>
  );
  }

  if (isTronAddress(address)) {
    return (
      <>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-sm text-muted">Copy TRON wallet</p>
            <h1 className="mt-1 font-mono text-2xl font-bold">{formatAddress(address)}</h1>
            <p className="mt-1 break-all font-mono text-xs text-muted">{address}</p>
          </div>
          <Link
            href={"/wallet/" + address}
            className="rounded-xl border border-border px-4 py-2 text-sm text-muted hover:text-foreground"
          >
            ← Back to wallet
          </Link>
        </div>
        <TronDirectDexPanel alphaAddress={address} />
      </div>
      <LegalNotice action="connecting your wallet or signing a transaction" />
      <DisclaimerBanner compact />
    </>
  );
  }

  if (isSolanaAddress(address)) {
    return (
      <>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-sm text-muted">Copy Solana wallet</p>
            <h1 className="mt-1 font-mono text-2xl font-bold">{formatAddress(address)}</h1>
            <p className="mt-1 break-all font-mono text-xs text-muted">{address}</p>
          </div>
          <Link
            href={`/wallet/${address}`}
            className="rounded-xl border border-border px-4 py-2 text-sm text-muted hover:text-foreground"
          >
            ← Back to wallet
          </Link>
        </div>
        <SolanaCopyPanel alphaAddress={address} />
      </div>
      <LegalNotice action="connecting your wallet or signing a transaction" />
      <DisclaimerBanner compact />
    </>
  );
  }

  if (isXrplAddress(address)) {
    const wallet = await getWalletBasicFromIndexer(address);
    return (
      <>
      <div className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="text-sm text-muted">Copy XRPL wallet</p>
            <h1 className="mt-1 font-mono text-2xl font-bold">{formatAddress(address)}</h1>
            <p className="mt-1 text-sm text-muted">
              {wallet?.strategy.archetype ?? "XRPL DEX Trader (Non-custodial XRPL signing)"}
            </p>
          </div>
          <Link
            href={`/wallet/${address}`}
            className="rounded-xl border border-border px-4 py-2 text-sm text-muted hover:text-foreground"
          >
            ← Back to wallet
          </Link>
        </div>
        <XrplCopyPanel alphaAddress={address} />
      </div>
      <LegalNotice action="connecting your wallet or signing a transaction" />
      <DisclaimerBanner compact />
    </>
  );
  }

  const wallet =
    (await getWalletBasicFromIndexer(address)) ??
    (await findBinanceBscWallet(address, await getDataContext()));
  if (!wallet) notFound();

  const directDexChains = wallet.chainsActive.filter((c): c is DirectDexChain => isDirectDexChain(c));

  return (
    <>
      <div className="space-y-8">
      <div>
        <p className="text-sm text-muted">Copy strategy</p>
        <h1 className="mt-1 font-mono text-2xl font-bold">{formatAddress(wallet.address)}</h1>
        <p className="mt-2 text-muted">{wallet.strategy.archetype}</p>
      </div>
      {directDexChains.map((chain) => (
        <EvmDirectDexPanel key={chain} alphaAddress={wallet.address} chain={chain} />
      ))}
      <MirrorConfigForm
        alphaWallet={wallet.address}
        isBscTarget={wallet.chainsActive.includes("bsc")}
        showSolanaConnect={false}
      />
      <LiveMirrorGuide />
    </div>
    <LegalNotice action="connecting your wallet or signing a transaction" />
    <DisclaimerBanner compact />
    </>
  );
}

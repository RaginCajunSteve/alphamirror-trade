import Link from "next/link";
import { DisclaimerBanner } from "@/components/DisclaimerBanner";
import { LegalNotice } from "@/components/LegalNotice";
import { notFound } from "next/navigation";
import { LiveMirrorGuide } from "@/components/LiveMirrorGuide";
import { MirrorConfigForm } from "@/components/MirrorConfigForm";
import { SolanaCopyPanel } from "@/components/SolanaCopyPanel";
import { XrplCopyPanel } from "@/components/XrplCopyPanel";
import { StellarCopyPanel } from "@/components/StellarCopyPanel";
import { EvmDirectDexPanel } from "@/components/EvmDirectDexPanel";
import { TronDirectDexPanel } from "@/components/TronDirectDexPanel";
import { TronPaperMirrorPanel } from "@/components/TronPaperMirrorPanel";
import { isDirectDexChain, type DirectDexChain } from "@/lib/lowest-cost/evm-direct-dex";
import { getWalletBasicFromIndexer } from "@/lib/indexer/leaderboard";
import { findBinanceBscWallet } from "@/lib/indexer/binance-bsc-leaderboard";
import { getDataContext } from "@/lib/data-adapter";
import { formatAddress } from "@/lib/scoring";
import { detectAddressChain, EVM_ADDRESS_RE, isSolanaAddress, isStellarAddress, isTronAddress, isXrplAddress } from "@/lib/validation";
import { isBurnAddress } from "@/lib/indexer/shared/burn-addresses.mjs";
import type { Metadata } from "next";

/** Native-token placeholder; never a copyable trader wallet. */
const NATIVE_PLACEHOLDER = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

function isUncopyableAddress(address: string): boolean {
  return isBurnAddress(address) || address.trim().toLowerCase() === NATIVE_PLACEHOLDER;
}

function assertCopyableAddress(address: string): void {
  if (!detectAddressChain(address) || isUncopyableAddress(address)) notFound();
}

function lookupAddress(address: string): string {
  return EVM_ADDRESS_RE.test(address) ? address.toLowerCase() : address;
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ address: string }>;
}): Promise<Metadata> {
  const { address } = await params;
  assertCopyableAddress(address);
  return {
    title: `Copy ${formatAddress(address)}`,
    alternates: { canonical: `/copy/${address}` },
  };
}

// Ranked wallets live in KV at runtime. Prerendering at build (when KV is empty)
// baked lowercase /copy/<addr> routes as 404 and cached burn-address notFound() as 500.
export const dynamic = "force-dynamic";
export const dynamicParams = true;

export default async function CopyWalletPage({
  params,
}: {
  params: Promise<{ address: string }>;
}) {
  const { address } = await params;
  assertCopyableAddress(address);
  const resolvedAddress = lookupAddress(address);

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
        <TronPaperMirrorPanel alphaAddress={address} />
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
    const wallet = await getWalletBasicFromIndexer(resolvedAddress);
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
    (await getWalletBasicFromIndexer(resolvedAddress)) ??
    (await findBinanceBscWallet(resolvedAddress, await getDataContext()));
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

/**
 * Share-link, X intent, and social metadata helpers for AlphaMirror.
 *
 * Privacy: share text and metadata describe AlphaMirror only. They never
 * include personal handles, personal domains, or a twitter:creator value.
 */
import type { Metadata } from "next";
import { sanitizeReferralCode, REFERRAL_PARAM } from "./referral";

export const SITE_URL = "https://alphamirror.trade";
export const SITE_NAME = "Alpha Mirror";
export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 630;

export const OG_CHAIN_LABELS: Record<string, string> = {
  ethereum: "Ethereum",
  base: "Base",
  arbitrum: "Arbitrum",
  optimism: "Optimism",
  polygon: "Polygon",
  bsc: "BSC",
  avalanche: "Avalanche",
  unichain: "Unichain",
  linea: "Linea",
  scroll: "Scroll",
  evm: "EVM",
  solana: "Solana",
  tron: "TRON",
  xrpl: "XRPL",
  stellar: "Stellar",
};

const EVM_RE = /^0x[0-9a-fA-F]{40}$/;
const XRPL_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const TRON_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
const STELLAR_RE = /^G[A-Z2-7]{55}$/;
const SOLANA_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export type OgCardType = "site" | "wallet" | "leaderboard";

/** Address-format family for a wallet address (null when unrecognized). */
export function detectOgAddressFamily(address: string): "evm" | "xrpl" | "tron" | "stellar" | "solana" | null {
  const a = address.trim();
  if (EVM_RE.test(a)) return "evm";
  if (XRPL_RE.test(a)) return "xrpl";
  if (TRON_RE.test(a)) return "tron";
  if (STELLAR_RE.test(a)) return "stellar";
  if (SOLANA_RE.test(a)) return "solana";
  return null;
}

export function isShareableWalletAddress(address: string): boolean {
  return detectOgAddressFamily(address) !== null;
}

export function shortenAddress(address: string): string {
  const a = address.trim();
  if (a.length <= 13) return a;
  return `${a.slice(0, 6)}...${a.slice(-4)}`;
}

/** Normalizes a chain hint to an allowlisted OG chain key, or null. */
export function normalizeOgChain(chain: unknown): string | null {
  if (typeof chain !== "string") return null;
  const key = chain.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(OG_CHAIN_LABELS, key) ? key : null;
}

/**
 * Chain label for a wallet: an explicit allowlisted chain hint wins when it is
 * compatible with the address format; otherwise the address family is used.
 */
export function walletChainLabel(address: string, chainHint?: unknown): string | null {
  const family = detectOgAddressFamily(address);
  if (!family) return null;
  const hint = normalizeOgChain(chainHint);
  if (hint) {
    const hintFamily = ["solana", "tron", "xrpl", "stellar"].includes(hint) ? hint : "evm";
    if (hintFamily === family) return OG_CHAIN_LABELS[hint];
  }
  return OG_CHAIN_LABELS[family];
}

export function ogImagePath(input: { type: OgCardType; address?: string; chain?: unknown }): string {
  const params = new URLSearchParams();
  params.set("type", input.type);
  if (input.type === "wallet" && input.address && isShareableWalletAddress(input.address)) {
    params.set("address", input.address.trim());
    const label = walletChainLabel(input.address, input.chain);
    const chainKey = normalizeOgChain(input.chain);
    if (label && chainKey) params.set("chain", chainKey);
  } else if (input.type === "leaderboard") {
    const chainKey = normalizeOgChain(input.chain);
    if (chainKey) params.set("chain", chainKey);
  }
  return `/api/og?${params.toString()}`;
}

/** Adds (or replaces) ?ref= on a site-relative path or absolute site URL. */
export function withReferral(urlOrPath: string, ref: unknown): string {
  const clean = sanitizeReferralCode(ref);
  const absolute = /^https?:\/\//i.test(urlOrPath);
  const url = new URL(urlOrPath, SITE_URL);
  if (clean) url.searchParams.set(REFERRAL_PARAM, clean);
  if (absolute) return url.toString();
  return `${url.pathname}${url.search}${url.hash}`;
}

/** Absolute https://alphamirror.trade URL for a site path, with optional referral. */
export function absoluteShareUrl(path: string, ref?: unknown): string {
  const url = new URL(path, SITE_URL);
  // Never share links to other origins.
  const safe = new URL(`${url.pathname}${url.search}${url.hash}`, SITE_URL);
  safe.searchParams.delete(REFERRAL_PARAM);
  const clean = sanitizeReferralCode(ref);
  if (clean) safe.searchParams.set(REFERRAL_PARAM, clean);
  return safe.toString();
}

export function walletSharePath(address: string): string {
  return `/wallet/${encodeURIComponent(address.trim())}`;
}

export function walletShareText(address: string, chainHint?: unknown): string {
  const label = walletChainLabel(address, chainHint);
  const short = shortenAddress(address);
  return label
    ? `Check out wallet ${short} on ${label} — tracked on Alpha Mirror`
    : `Check out this wallet on Alpha Mirror`;
}

export function leaderboardShareText(chainHint?: unknown): string {
  const chain = normalizeOgChain(chainHint);
  const label = chain && chain !== "evm" ? OG_CHAIN_LABELS[chain] : null;
  return label
    ? `Top ${label} wallets ranked by historical risk-adjusted ROI on Alpha Mirror`
    : `Top on-chain wallets ranked by historical risk-adjusted ROI across multiple chains on Alpha Mirror`;
}

/** Builds an X (Twitter) web intent URL. Opens the composer; nothing is posted automatically. */
export function buildXIntentUrl(text: string, url: string): string {
  const params = new URLSearchParams();
  params.set("text", text);
  params.set("url", url);
  return `https://x.com/intent/tweet?${params.toString()}`;
}

interface SocialMetaInput {
  title: string;
  description: string;
  path: string;
  imagePath: string;
  imageAlt: string;
}

/** openGraph + twitter metadata block (no creator/site handle). */
export function socialMetadata(input: SocialMetaInput): Pick<Metadata, "openGraph" | "twitter"> {
  const image = {
    url: input.imagePath,
    width: OG_IMAGE_WIDTH,
    height: OG_IMAGE_HEIGHT,
    alt: input.imageAlt,
    type: "image/png",
  };
  return {
    openGraph: {
      type: "website",
      siteName: SITE_NAME,
      locale: "en_US",
      url: new URL(input.path, SITE_URL).toString(),
      title: input.title,
      description: input.description,
      images: [image],
    },
    twitter: {
      card: "summary_large_image",
      title: input.title,
      description: input.description,
      images: [{ url: input.imagePath, alt: input.imageAlt }],
    },
  };
}

export function walletMetadata(address: string, chainHint?: unknown): Metadata {
  const short = shortenAddress(address);
  const label = walletChainLabel(address, chainHint);
  const valid = isShareableWalletAddress(address);
  const title = valid ? `Wallet ${short}${label ? ` on ${label}` : ""}` : "Wallet";
  const description = valid
    ? `Historical on-chain performance for ${label ? `${label} ` : ""}wallet ${short} on Alpha Mirror. Estimates only; past performance does not guarantee future results.`
    : "Historical on-chain wallet performance on Alpha Mirror.";
  const path = valid ? walletSharePath(address) : "/leaderboard";
  return {
    title,
    description,
    alternates: { canonical: path },
    ...socialMetadata({
      title: `${title} · ${SITE_NAME}`,
      description,
      path,
      imagePath: valid ? ogImagePath({ type: "wallet", address, chain: chainHint }) : ogImagePath({ type: "site" }),
      imageAlt: valid ? `Alpha Mirror wallet card for ${short}` : "Alpha Mirror",
    }),
  };
}

export function leaderboardMetadata(chainHint?: unknown): Metadata {
  const chain = normalizeOgChain(chainHint);
  const label = chain && chain !== "evm" ? OG_CHAIN_LABELS[chain] : null;
  const title = label
    ? `${label} Leaderboard — Historical on-chain wallet rankings`
    : "Leaderboard — Historical on-chain wallet rankings";
  const description = label
    ? `${label} wallets ranked by historical risk-adjusted ROI on Alpha Mirror. Estimates only; past performance does not guarantee future results.`
    : "Wallets ranked by historical risk-adjusted ROI across Solana, TRON, XRPL, Stellar, and EVM chains. Estimates only; past performance does not guarantee future results.";
  return {
    title,
    description,
    alternates: { canonical: "/leaderboard" },
    ...socialMetadata({
      title: `${title} · ${SITE_NAME}`,
      description,
      path: "/leaderboard",
      imagePath: ogImagePath({ type: "leaderboard", chain }),
      imageAlt: label ? `Alpha Mirror ${label} leaderboard` : "Alpha Mirror multi-chain leaderboard",
    }),
  };
}

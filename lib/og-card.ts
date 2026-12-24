/**
 * AlphaMirror OpenGraph card renderer (1200x630 PNG via next/og ImageResponse).
 *
 * next/og ships with Next.js and bundles cleanly into the OpenNext Cloudflare
 * Worker (resvg.wasm + yoga.wasm are emitted as Worker modules). Only fixed
 * brand copy and validated, shortened addresses are drawn — never user-supplied
 * free text and never personal handles.
 */
import { ImageResponse } from "next/og";
import { createElement as h, type ReactElement, type ReactNode } from "react";
import {
  OG_CHAIN_LABELS,
  OG_IMAGE_HEIGHT,
  OG_IMAGE_WIDTH,
  isShareableWalletAddress,
  normalizeOgChain,
  shortenAddress,
  walletChainLabel,
  type OgCardType,
} from "./share";

export interface OgCardSpec {
  type: OgCardType;
  eyebrow: string;
  headline: string;
  subline: string;
  badge: string | null;
  mono: boolean;
}

export function parseOgCardType(raw: string | null): OgCardType {
  return raw === "wallet" || raw === "leaderboard" ? raw : "site";
}

export function buildOgCardSpec(params: URLSearchParams): OgCardSpec {
  const type = parseOgCardType(params.get("type"));
  const chain = normalizeOgChain(params.get("chain"));

  if (type === "wallet") {
    const address = (params.get("address") ?? "").trim();
    if (isShareableWalletAddress(address)) {
      const label = walletChainLabel(address, chain);
      return {
        type,
        eyebrow: "Tracked wallet",
        headline: shortenAddress(address),
        subline: "Historical on-chain performance · risk-adjusted ROI · strategy breakdown",
        badge: label,
        mono: true,
      };
    }
  }

  if (type === "leaderboard") {
    const label = chain && chain !== "evm" ? OG_CHAIN_LABELS[chain] : null;
    return {
      type,
      eyebrow: "Leaderboard",
      headline: label ? `Top ${label} wallets` : "Top on-chain wallets",
      subline: "Ranked by historical risk-adjusted ROI across Solana, TRON, XRPL, Stellar & EVM chains",
      badge: label ?? "Multi-chain",
      mono: false,
    };
  }

  return {
    type: "site",
    eyebrow: "Non-custodial wallet rankings",
    headline: "Discover top on-chain wallets",
    subline: "Explore historically top-ranked wallets and mirror strategies from your own wallet",
    badge: "Multi-chain",
    mono: false,
  };
}

/** Card markup built with createElement (no JSX) so plain Node tests can import this module. */
export function ogCardElement(spec: OgCardSpec): ReactElement {
  const div = (style: Record<string, unknown>, ...children: ReactNode[]) => h("div", { style }, ...children);
  return div(
    {
      width: "100%",
      height: "100%",
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
      padding: "64px 72px",
      backgroundColor: BG,
      backgroundImage: "radial-gradient(circle at 85% 15%, rgba(52,211,153,0.18) 0%, rgba(7,11,18,0) 55%)",
      color: FG,
      fontFamily: "sans-serif",
    },
    div(
      { display: "flex", alignItems: "center", justifyContent: "space-between" },
      div(
        { display: "flex", alignItems: "center" },
        div({ display: "flex", width: 44, height: 44, borderRadius: 12, backgroundColor: ACCENT, marginRight: 18 }),
        div({ display: "flex", fontSize: 36, fontWeight: 700 }, "Alpha Mirror"),
      ),
      spec.badge
        ? div(
            {
              display: "flex",
              padding: "10px 22px",
              borderRadius: 999,
              border: `2px solid ${ACCENT}`,
              backgroundColor: SURFACE,
              color: ACCENT,
              fontSize: 28,
            },
            spec.badge,
          )
        : null,
    ),
    div(
      { display: "flex", flexDirection: "column" },
      div({ display: "flex", fontSize: 28, color: MUTED, marginBottom: 14, letterSpacing: 2 }, spec.eyebrow.toUpperCase()),
      div(
        {
          display: "flex",
          fontSize: spec.mono ? 104 : 80,
          fontWeight: 700,
          lineHeight: 1.05,
          color: spec.mono ? ACCENT : FG,
        },
        spec.headline,
      ),
      div({ display: "flex", fontSize: 30, color: MUTED, marginTop: 22 }, spec.subline),
    ),
    div(
      {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        borderTop: `2px solid ${BORDER}`,
        paddingTop: 26,
        fontSize: 28,
      },
      div({ display: "flex", color: FG }, "alphamirror.trade"),
      div({ display: "flex", color: MUTED }, "Estimates only · Not financial advice"),
    ),
  );
}

const BG = "#070b12";
const SURFACE = "#0f1623";
const BORDER = "#243044";
const MUTED = "#8b9bb8";
const ACCENT = "#34d399";
const FG = "#e8edf5";

export function renderOgCard(spec: OgCardSpec): ImageResponse {
  return new ImageResponse(
    ogCardElement(spec),
    { width: OG_IMAGE_WIDTH, height: OG_IMAGE_HEIGHT },
  );
}

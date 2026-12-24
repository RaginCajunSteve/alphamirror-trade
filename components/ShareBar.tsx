"use client";

import { useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { sanitizeReferralCode } from "@/lib/referral";
import {
  absoluteShareUrl,
  buildXIntentUrl,
  leaderboardShareText,
  walletShareText,
} from "@/lib/share";

export interface ShareBarProps {
  /** Site-relative path to share, e.g. /wallet/0x... or /leaderboard */
  path: string;
  kind: "wallet" | "leaderboard";
  /** Tracked wallet address (wallet pages). */
  address?: string;
  /** Optional chain hint (address family or chain key). */
  chain?: string | null;
  className?: string;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to legacy copy
  }
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export function ShareBar({ path, kind, address, chain, className }: ShareBarProps) {
  const { address: connected } = useAccount();
  const myRef = sanitizeReferralCode(connected);
  const [includeRef, setIncludeRef] = useState(false);
  const [viewQuery, setViewQuery] = useState("");
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const [inviteCopied, setInviteCopied] = useState(false);

  // Leaderboard: share the current filtered view (window/chain), minus any incoming ref.
  // Filters update the URL via history.replaceState, so re-read it on interaction/focus.
  const syncViewQuery = () => {
    if (kind !== "leaderboard" || typeof window === "undefined") return;
    const current = new URLSearchParams(window.location.search);
    const keep = new URLSearchParams();
    for (const key of ["window", "chain"]) {
      const v = current.get(key);
      if (v && /^[a-z0-9]{2,12}$/i.test(v)) keep.set(key, v);
    }
    setViewQuery(keep.toString());
  };

  useEffect(() => {
    syncViewQuery();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);

  const ref = includeRef && myRef ? myRef : null;
  const sharePath = viewQuery ? `${path}?${viewQuery}` : path;
  const shareUrl = useMemo(() => absoluteShareUrl(sharePath, ref), [sharePath, ref]);
  const text =
    kind === "wallet" && address ? walletShareText(address, chain) : leaderboardShareText(chain);
  const intentUrl = buildXIntentUrl(text, shareUrl);

  useEffect(() => {
    if (copied === "idle") return;
    const t = setTimeout(() => setCopied("idle"), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  useEffect(() => {
    if (!inviteCopied) return;
    const t = setTimeout(() => setInviteCopied(false), 2000);
    return () => clearTimeout(t);
  }, [inviteCopied]);

  const buttonClass =
    "inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs text-muted transition-colors hover:border-accent/60 hover:text-foreground";

  return (
    <div
      className={`flex flex-wrap items-center gap-2 ${className ?? ""}`}
      data-testid="share-bar"
      onPointerDownCapture={syncViewQuery}
      onFocusCapture={syncViewQuery}
      aria-label="Share"
    >
      <a
        href={intentUrl}
        target="_blank"
        rel="noopener noreferrer"
        className={buttonClass}
        data-testid="share-on-x"
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" className="h-3.5 w-3.5 fill-current">
          <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
        </svg>
        Share on X
      </a>
      <button
        type="button"
        className={buttonClass}
        data-testid="copy-link"
        onClick={async () => setCopied((await copyText(shareUrl)) ? "copied" : "failed")}
      >
        {copied === "copied" ? "Copied!" : copied === "failed" ? "Copy failed" : "Copy link"}
      </button>
      {myRef && (
        <>
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted">
            <input
              type="checkbox"
              className="accent-emerald-400"
              checked={includeRef}
              onChange={(e) => setIncludeRef(e.target.checked)}
              data-testid="include-referral"
            />
            Include my referral link
          </label>
          <button
            type="button"
            className={buttonClass}
            data-testid="copy-invite"
            onClick={async () => setInviteCopied(await copyText(absoluteShareUrl("/", myRef)))}
            title="Copy an invite link to alphamirror.trade with your wallet as the referral code"
          >
            {inviteCopied ? "Invite copied!" : "Copy invite link"}
          </button>
        </>
      )}
      <span className="sr-only" aria-live="polite">
        {copied === "copied" ? "Link copied" : ""}
      </span>
    </div>
  );
}

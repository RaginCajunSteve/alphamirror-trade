"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { formatAddress } from "@/lib/scoring";
import { useWalletAddress, useWalletAuth, walletFetch } from "@/lib/wallet-auth-client";
import {
  ammSwapOut,
  describeSimulateResult,
  interpretValidatedTx,
  issuerRequiresAuth,
  midRate,
  midRelativeSlippage,
  oppositeBestRate,
  preflightXrplOffer,
  walkFundedBookDepth,
  xrpToDropsString,
  type BookOffer,
  type TxOutcome,
} from "@/lib/xrpl-dex-quote";

/** A live quote older than this is treated as stale and must be refreshed before signing. */
const QUOTE_MAX_AGE_MS = 60_000;
const BOOK_DEPTH_LIMIT = 25;
const LAST_LEDGER_OFFSET = 20;

interface XrplPair {
  id: string;
  label: string;
  side: "sell_xrp" | "buy_xrp";
  currency: string;
  currencyLabel: string;
  issuer: string;
}

const XRPL_PAIRS: XrplPair[] = [
  {
    id: "xrp-rlusd",
    label: "XRP → RLUSD (Ripple)",
    side: "sell_xrp",
    currency: "524C555344000000000000000000000000000000",
    currencyLabel: "RLUSD",
    issuer: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De",
  },
  {
    id: "xrp-usd-bitstamp",
    label: "XRP → USD (Bitstamp)",
    side: "sell_xrp",
    currency: "USD",
    currencyLabel: "USD",
    issuer: "rvYAfWj5gh67oV6fW32ZzP3Aw4Eubs59B",
  },
  {
    id: "xrp-usdc",
    label: "XRP → USDC (Circle)",
    side: "sell_xrp",
    currency: "5553444300000000000000000000000000000000",
    currencyLabel: "USDC",
    issuer: "rGm7WCVp9gb4jZHWTEtGUr4dd74z2XuWhE",
  },
  {
    id: "rlusd-xrp",
    label: "RLUSD → XRP",
    side: "buy_xrp",
    currency: "524C555344000000000000000000000000000000",
    currencyLabel: "RLUSD",
    issuer: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De",
  },
];

const XRPL_PUBLIC_RPCS = ["https://xrplcluster.com", "https://s1.ripple.com:51234"];

interface QueuedXrplSignal {
  id?: string;
  alphaWallet: string;
  chain: string;
  txHash?: string;
  txType?: string;
  ledgerSeq?: number;
  detail?: string;
  timestamp?: string;
  status?: string;
}

interface XrplQuoteState {
  rate: number;
  estimatedOut: number;
  minOut: number;
  source: "book_offers" | "amm_info";
  offerCount: number;
  ammPoolNote?: string;
  /** Funded input capacity across the returned offers (input units). */
  inputDepth?: number;
  unfundedOffers?: number;
  /** Effective output-per-input fill price for the requested size. */
  effectiveRate: number;
  mid: number | null;
  /** Fraction worse than mid (positive = worse). */
  slippageVsMid: number | null;
  partial: boolean;
  unfilledIn: number;
  offersUsed: number;
  /** Inputs the quote was computed for; signing requires they still match. */
  pairId: string;
  amountKey: string;
  fetchedAt: number;
  validatedLedger: number | null;
  warning?: string;
}

type ResultTone = "success" | "error" | "info";

interface PaperFillRecord {
  id: string;
  tradeUsd: number;
  entryPriceUsd: number | null;
  pnlUsd: number;
  priceSource?: string;
  estimatedCostUsd?: number;
  xrplPair?: string;
}

/**
 * Inline wallet sign-in shown right under the XRPL paper buttons when /api/mirrors returns 401.
 * Uses the same prefetched-nonce sign-in as WalletGate, so MetaMask is called inside the tap.
 */
function PaperInlineSignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const address = useWalletAddress();
  if (!address) {
    return (
      <div className="rounded-lg border border-amber-400/40 bg-amber-400/5 p-3 text-xs space-y-2" data-testid="xrpl-paper-signin">
        <p className="text-amber-300">
          Sign in with your wallet first. Paper mirrors are saved to your signed-in account. Connect your wallet
          (top right), then sign in and tap the button again.
        </p>
        <Link href="/dashboard" className="inline-block text-accent hover:underline">Connect and sign in on the dashboard →</Link>
      </div>
    );
  }
  return <PaperInlineSignInForAddress address={address} onSignedIn={onSignedIn} />;
}

function PaperInlineSignInForAddress({ address, onSignedIn }: { address: string; onSignedIn: () => void }) {
  const { authenticated, busy, phase, error, signIn, cancel } = useWalletAuth(address);
  const retried = useRef(false);
  const sawSignedOut = useRef(false);
  useEffect(() => {
    if (busy) return;
    if (!authenticated) {
      sawSignedOut.current = true;
      return;
    }
    // Only auto-retry after the user signs in here. If the session already looked valid when the
    // server said 401, don't loop; let the user tap Retry.
    if (sawSignedOut.current && !retried.current) {
      retried.current = true;
      onSignedIn();
    }
  }, [authenticated, busy, onSignedIn]);
  if (authenticated) {
    return (
      <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-3 text-xs space-y-2" data-testid="xrpl-paper-signin" role="status">
        <p className="text-emerald-400">Signed in.</p>
        <button type="button" onClick={onSignedIn}
          className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-black">
          Retry
        </button>
      </div>
    );
  }
  const label = phase === "checking"
    ? "Checking session…"
    : phase === "signing"
      ? "Waiting for signature…"
      : phase === "verifying"
        ? "Verifying…"
        : "Sign message to continue";
  return (
    <div className="rounded-lg border border-amber-400/40 bg-amber-400/5 p-3 text-xs space-y-2" data-testid="xrpl-paper-signin">
      <p className="text-amber-300">
        Your wallet <span className="font-mono break-all">{formatAddress(address)}</span> is connected but not signed in yet.
        Sign the message to save this paper mirror to your account. It does not move funds.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy} onClick={signIn} aria-busy={busy}
          className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-black disabled:opacity-60">
          {busy && phase !== "idle" ? label : "Sign message to continue"}
        </button>
        {busy && phase !== "checking" && (
          <button type="button" onClick={cancel}
            className="rounded-lg border border-border px-3 py-2 text-xs font-medium text-foreground hover:border-accent/50">
            Cancel
          </button>
        )}
      </div>
      {error && <p role="alert" className="text-red-400">{error}</p>}
    </div>
  );
}

const PAPER_SIM_COST_BPS = 30; // matches workers/paper-pnl.mjs PAPER_COST_BPS (0.30% fee + slippage)
const XRPL_PAPER_LABEL = "Paper / Simulated — no on-chain XRPL transaction";

async function queryXrplRpc(method: string, params: Record<string, unknown>, opts?: { returnErrors?: boolean }) {
  let lastErr: unknown = null;
  for (const url of XRPL_PUBLIC_RPCS) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ method, params: [params] }),
      });
      if (!res.ok) continue;
      const json = (await res.json()) as { result?: Record<string, unknown> };
      if (json.result && (opts?.returnErrors || json.result.status !== "error")) return json.result;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("XRPL public RPC unavailable");
}

/** Pull a tx hash out of the various Crossmark / GemWallet response shapes. */
function extractTxHash(res: unknown): string | null {
  const seen = new Set<unknown>();
  const walk = (v: unknown, depth: number): string | null => {
    if (!v || typeof v !== "object" || depth > 6 || seen.has(v)) return null;
    seen.add(v);
    const o = v as Record<string, unknown>;
    for (const k of ["hash", "txHash", "txid"]) {
      const h = o[k];
      if (typeof h === "string" && /^[0-9A-Fa-f]{64}$/.test(h)) return h.toUpperCase();
    }
    for (const child of Object.values(o)) {
      const h = walk(child, depth + 1);
      if (h) return h;
    }
    return null;
  };
  return walk(res, 0);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll public XRPL \`tx\` until the transaction is in a validated ledger (or timeout),
 * then interpret meta.TransactionResult. Only validated results are final.
 */
async function waitForValidatedXrplResult(hash: string, timeoutMs = 45_000): Promise<TxOutcome> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tx = await queryXrplRpc("tx", { transaction: hash, binary: false }, { returnErrors: true });
      if (tx && tx.validated === true) {
        return interpretValidatedTx(tx as { validated?: boolean; meta?: unknown });
      }
    } catch {
      // transient RPC error: keep polling until the timeout
    }
    await sleep(2_000);
  }
  return {
    kind: "pending",
    message: "Submitted (hash " + hash + ") but not confirmed in a validated ledger within " + Math.round(timeoutMs / 1000) +
      " s. This is NOT a confirmed fill; check the hash on an XRPL explorer before retrying.",
  };
}

function parseXrplAmountValue(amt: unknown): number {
  if (typeof amt === "string") return Number(amt) / 1_000_000;
  if (amt && typeof amt === "object" && "value" in amt) {
    return Number((amt as { value: string }).value);
  }
  return 0;
}

export function XrplCopyPanel({ alphaAddress }: { alphaAddress: string }) {
  const [connectedWallet, setConnectedWallet] = useState<{ provider: "crossmark" | "gemwallet" | "xaman"; address: string } | null>(null);
  const [pairId, setPairId] = useState<string>(XRPL_PAIRS[0].id);
  const [amountIn, setAmountIn] = useState<string>("25");
  const [slippagePct, setSlippagePct] = useState<number>(1);
  const [quote, setQuote] = useState<XrplQuoteState | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [signals, setSignals] = useState<QueuedXrplSignal[]>([]);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showXamanPanel, setShowXamanPanel] = useState(false);
  const [resultTone, setResultTone] = useState<ResultTone>("info");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [tradeMode, setTradeMode] = useState<"paper" | "live">("paper");
  const [paperCapUsd, setPaperCapUsd] = useState<string>("100");
  const [paperSizeXrp, setPaperSizeXrp] = useState<string>("25");
  const [paperSlippagePct, setPaperSlippagePct] = useState<number>(1);
  const [paperBusy, setPaperBusy] = useState<"mirror" | "fill" | null>(null);
  const [paperMsg, setPaperMsg] = useState<string | null>(null);
  const [paperErr, setPaperErr] = useState<string | null>(null);
  const [paperNeedsSignIn, setPaperNeedsSignIn] = useState(false);
  const [fillMsg, setFillMsg] = useState<string | null>(null);
  const [fillErr, setFillErr] = useState<string | null>(null);
  const [fillNeedsSignIn, setFillNeedsSignIn] = useState(false);
  const [paperRedirecting, setPaperRedirecting] = useState(false);
  const router = useRouter();
  const [paperFill, setPaperFill] = useState<PaperFillRecord | null>(null);

  const pair = useMemo(() => XRPL_PAIRS.find((p) => p.id === pairId) ?? XRPL_PAIRS[0], [pairId]);

  useEffect(() => {
    let active = true;
    fetch("/api/auth/session")
      .then((r) => (r.ok ? r.json() : null))
      .then((session: { authenticated?: boolean } | null) => {
        if (!session?.authenticated) return null;
        return fetch("/api/mirror-queue");
      })
      .then((r) => (r && r.ok ? r.json() : null))
      .then((payload: { signals?: QueuedXrplSignal[] } | null) => {
        if (!active || !payload?.signals) return;
        const xrplOnly = payload.signals.filter((s) => s.chain === "xrpl");
        const matching = xrplOnly.filter((s) => s.alphaWallet === alphaAddress);
        setSignals((matching.length > 0 ? matching : xrplOnly).slice(0, 8));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [alphaAddress]);

  async function fetchLiveXrplQuote() {
    setQuoteLoading(true);
    setErrorMsg(null);
    try {
      const amtNum = Number(amountIn);
      if (!Number.isFinite(amtNum) || amtNum <= 0) throw new Error("Enter a positive amount");

      const token = { currency: pair.currency, issuer: pair.issuer };
      const xrp = { currency: "XRP" };
      // Book we trade against: taker_gets = what we receive, taker_pays = what we pay.
      const takerGets = pair.side === "sell_xrp" ? token : xrp;
      const takerPays = pair.side === "sell_xrp" ? xrp : token;

      const [bookRes, oppRes, ammRes, ledgerRes] = await Promise.allSettled([
        queryXrplRpc("book_offers", { taker_gets: takerGets, taker_pays: takerPays, limit: BOOK_DEPTH_LIMIT, ledger_index: "validated" }),
        queryXrplRpc("book_offers", { taker_gets: takerPays, taker_pays: takerGets, limit: 5, ledger_index: "validated" }),
        queryXrplRpc("amm_info", { asset: xrp, asset2: token, ledger_index: "validated" }),
        queryXrplRpc("ledger", { ledger_index: "validated" }),
      ]);

      let validatedLedger: number | null = null;
      if (ledgerRes.status === "fulfilled") {
        const idx = (ledgerRes.value?.ledger as { ledger_index?: number | string } | undefined)?.ledger_index ?? ledgerRes.value?.ledger_index;
        const n = Number(idx);
        if (Number.isFinite(n) && n > 0) validatedLedger = n;
      }

      let ammPoolNote: string | undefined;
      let ammOut = 0;
      let ammSpot = 0;
      if (ammRes.status === "fulfilled" && ammRes.value?.amm) {
        const amm = ammRes.value.amm as { amount?: unknown; amount2?: unknown; trading_fee?: number };
        const a1 = amm.amount;
        const a2 = amm.amount2;
        const xrpPool = typeof a1 === "string" ? parseXrplAmountValue(a1) : parseXrplAmountValue(a2);
        const iouPool = typeof a1 === "string" ? parseXrplAmountValue(a2) : parseXrplAmountValue(a1);
        if (xrpPool > 0 && iouPool > 0) {
          ammPoolNote = "AMM pool: " + Math.round(xrpPool).toLocaleString() + " XRP / " + Math.round(iouPool).toLocaleString() + " " + pair.currencyLabel;
          const [rIn, rOut] = pair.side === "sell_xrp" ? [xrpPool, iouPool] : [iouPool, xrpPool];
          ammSpot = rOut / rIn;
          ammOut = ammSwapOut(rIn, rOut, amtNum, Number(amm.trading_fee ?? 0));
        }
      }

      const offers = bookRes.status === "fulfilled" && Array.isArray(bookRes.value?.offers) ? (bookRes.value.offers as BookOffer[]) : [];
      const walk = walkFundedBookDepth(offers, amtNum);
      const oppOffers = oppRes.status === "fulfilled" && Array.isArray(oppRes.value?.offers) ? (oppRes.value.offers as BookOffer[]) : [];

      let next: XrplQuoteState;
      const common = { pairId: pair.id, amountKey: String(amtNum), fetchedAt: Date.now(), validatedLedger, ammPoolNote };
      const inLabel = pair.side === "sell_xrp" ? "XRP" : pair.currencyLabel;

      if (walk) {
        // Size-aware: walk funded depth for the requested size (trading.md 3.4).
        const mid = midRate(walk.bestRate, oppositeBestRate(oppOffers));
        const warning = walk.partial
          ? "Insufficient funded book depth for this size: only " + walk.filledIn.toFixed(4) + " of " + amtNum + " " + inLabel +
            " can fill across the top " + BOOK_DEPTH_LIMIT + " offers. Reduce the amount, or the Immediate-or-Cancel order may only partly fill or be killed."
          : undefined;
        next = {
          ...common,
          rate: walk.bestRate,
          effectiveRate: walk.effectiveRate,
          estimatedOut: walk.estimatedOut,
          minOut: walk.estimatedOut * (1 - slippagePct / 100),
          source: "book_offers",
          offerCount: walk.liveOffers,
          inputDepth: walk.inputDepth,
          unfundedOffers: walk.unfundedOffers,
          mid,
          slippageVsMid: walk.partial ? null : midRelativeSlippage(walk.effectiveRate, mid),
          partial: walk.partial,
          unfilledIn: walk.unfilledIn,
          offersUsed: walk.offersUsed,
          warning,
        };
      } else if (ammOut > 0) {
        // AMM fallback only when the book has no funded depth.
        next = {
          ...common,
          rate: ammSpot,
          effectiveRate: ammOut / amtNum,
          estimatedOut: ammOut,
          minOut: ammOut * (1 - slippagePct / 100),
          source: "amm_info",
          offerCount: 0,
          unfundedOffers: offers.length,
          mid: ammSpot,
          slippageVsMid: midRelativeSlippage(ammOut / amtNum, ammSpot),
          partial: false,
          unfilledIn: 0,
          offersUsed: 0,
          warning: "No funded order-book offers; estimate uses the AMM pool curve (including its trading fee).",
        };
      } else {
        throw new Error("No funded XRPL orderbook depth or AMM liquidity found for this pair. Signing stays disabled until a live quote is available.");
      }
      setQuote(next);
    } catch (err) {
      setQuote(null);
      setErrorMsg(err instanceof Error ? err.message : "Failed to quote XRPL orderbook/AMM");
    } finally {
      setQuoteLoading(false);
    }
  }

  const amtNumNow = Number(amountIn);
  const quoteMatchesInputs =
    !!quote && quote.pairId === pair.id && Number.isFinite(amtNumNow) && quote.amountKey === String(amtNumNow);
  const quoteFresh = quoteMatchesInputs && !!quote && nowMs - quote.fetchedAt <= QUOTE_MAX_AGE_MS;
  const canSign = quoteFresh && !quoteLoading && !quote?.partial;
  useEffect(() => {
    if (!quote) return;
    setNowMs(Date.now());
    const t = setTimeout(() => setNowMs(Date.now()), Math.max(QUOTE_MAX_AGE_MS - (Date.now() - quote.fetchedAt), 0) + 50);
    return () => clearTimeout(t);
  }, [quote]);

  const signBlockedReason = !quote
    ? "Fetch a live XRPL quote before signing."
    : !quoteMatchesInputs
      ? "Amount or pair changed since the last quote. Fetch a fresh live quote before signing."
      : !quoteFresh
        ? "The live quote is older than 60 seconds. Fetch a fresh live quote before signing."
        : quote?.partial
          ? "Signing is disabled: the funded book depth cannot fill this size."
          : null;

  const unsignedOfferTx = useMemo(() => {
    const amtNum = Number(amountIn);
    const validAmt = Number.isFinite(amtNum) && amtNum > 0 ? amtNum : 0;
    // No hardcoded fallback price: without a matching live quote the payload carries no minimum output.
    const minOut = quote && quote.pairId === pair.id && quote.amountKey === String(amtNum)
      ? quote.estimatedOut * (1 - slippagePct / 100)
      : null;
    const account = connectedWallet?.address || "rYOUR_XRPL_ACCOUNT_ADDRESS";
    const lls = quote?.validatedLedger && minOut !== null ? { LastLedgerSequence: quote.validatedLedger + LAST_LEDGER_OFFSET } : {};
    const memos = [
      {
        Memo: {
          MemoData: Array.from(new TextEncoder().encode("alphamirror:" + alphaAddress))
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("")
            .toUpperCase(),
        },
      },
    ];

    // tfImmediateOrCancel (0x00020000 = 131072) protects against resting stale limit orders
    if (pair.side === "sell_xrp") {
      return {
        TransactionType: "OfferCreate",
        Account: account,
        Flags: 131072,
        TakerGets: xrpToDropsString(validAmt),
        TakerPays: {
          currency: pair.currency,
          issuer: pair.issuer,
          value: minOut === null ? "FETCH_LIVE_QUOTE_FIRST" : minOut.toFixed(6),
        },
        ...lls,
        Memos: memos,
      };
    }
    return {
      TransactionType: "OfferCreate",
      Account: account,
      Flags: 131072,
      TakerGets: {
        currency: pair.currency,
        issuer: pair.issuer,
        value: validAmt.toFixed(6),
      },
      TakerPays: minOut === null ? "FETCH_LIVE_QUOTE_FIRST" : xrpToDropsString(minOut),
      ...lls,
      Memos: memos,
    };
  }, [amountIn, quote, pair, connectedWallet, alphaAddress, slippagePct]);

  async function connectCrossmark() {
    setErrorMsg(null);
    setStatusMsg(null);
    const w = window as unknown as {
      xrpl?: { crossmark?: { async?: { signInAndWait?: () => Promise<{ response?: { data?: { address?: string } } }> } } };
    };
    const sdk = w.xrpl?.crossmark?.async;
    if (!sdk?.signInAndWait) {
      setErrorMsg("Crossmark browser extension not detected. Install Crossmark or use GemWallet / Xaman.");
      return;
    }
    try {
      const res = await sdk.signInAndWait();
      const addr = res?.response?.data?.address;
      if (!addr) throw new Error("Crossmark did not return an XRPL address");
      setConnectedWallet({ provider: "crossmark", address: addr });
      setStatusMsg(`Connected Crossmark: ${formatAddress(addr)}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Crossmark connection failed");
    }
  }

  async function connectGemWallet() {
    setErrorMsg(null);
    setStatusMsg(null);
    const w = window as unknown as {
      gemWallet?: { getAddress?: () => Promise<{ result?: { address?: string } }> };
    };
    if (!w.gemWallet?.getAddress) {
      setErrorMsg("GemWallet browser extension not detected. Install GemWallet or use Crossmark / Xaman.");
      return;
    }
    try {
      const res = await w.gemWallet.getAddress();
      const addr = res?.result?.address;
      if (!addr) throw new Error("GemWallet did not return an XRPL address");
      setConnectedWallet({ provider: "gemwallet", address: addr });
      setStatusMsg(`Connected GemWallet: ${formatAddress(addr)}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "GemWallet connection failed");
    }
  }

  function showResult(msg: string, tone: ResultTone) {
    setResultTone(tone);
    setStatusMsg(msg);
  }

  async function reportValidatedResult(hash: string | null, provider: string) {
    if (!hash) {
      showResult("Submitted via " + provider + ", but the wallet did not return a transaction hash, so the validated result could not be checked. Check your account on an XRPL explorer before retrying.", "info");
      return;
    }
    showResult("Submitted via " + provider + ": " + hash + ". Waiting for a validated ledger result…", "info");
    const outcome = await waitForValidatedXrplResult(hash);
    const link = " https://livenet.xrpl.org/transactions/" + hash;
    if (outcome.kind === "success") showResult("Confirmed via " + provider + " — " + outcome.message + link, "success");
    else if (outcome.kind === "not_filled") showResult(outcome.message + link, "error");
    else showResult(outcome.message, "info");
  }

  async function signWithConnectedXrplWallet() {
    setErrorMsg(null);
    setStatusMsg(null);
    if (!quoteFresh) {
      setErrorMsg((signBlockedReason ?? "Fetch a live XRPL quote before signing."));
      return;
    }
    if (quote?.partial) {
      setErrorMsg(quote.warning ?? "Insufficient funded book depth for this size.");
      return;
    }
    if (!connectedWallet) {
      setShowXamanPanel(true);
      setStatusMsg("Connect Crossmark or GemWallet above, or sign the unsigned payload in Xaman (Xumm).");
      return;
    }
    setBusy(true);
    try {
      const problems = await runXrplPreflight(connectedWallet.address);
      if (problems.length > 0) {
        setErrorMsg("Pre-flight check failed: " + problems.join(" "));
        return;
      }
      if (connectedWallet.provider === "crossmark") {
        const w = window as unknown as {
          xrpl?: { crossmark?: { async?: { signAndSubmitAndWait?: (tx: unknown) => Promise<{ response?: { data?: { resp?: { result?: { hash?: string } } } } }> } } };
        };
        const res = await w.xrpl?.crossmark?.async?.signAndSubmitAndWait?.(unsignedOfferTx);
        await reportValidatedResult(extractTxHash(res), "Crossmark");
      } else if (connectedWallet.provider === "gemwallet") {
        const w = window as unknown as {
          gemWallet?: { submitTransaction?: (arg: { transaction: unknown }) => Promise<{ result?: { hash?: string } }> };
        };
        const res = await w.gemWallet?.submitTransaction?.({ transaction: unsignedOfferTx });
        await reportValidatedResult(extractTxHash(res), "GemWallet");
      } else {
        setShowXamanPanel(true);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "XRPL signing cancelled or failed");
    } finally {
      setBusy(false);
    }
  }

  async function runXrplPreflight(account: string): Promise<string[]> {
    // Guardrails from the official XRPL Trading skill: trust line, reserve, then simulate.
    try {
      const [info, lines, server] = await Promise.all([
        queryXrplRpc("account_info", { account, ledger_index: "validated" }),
        queryXrplRpc("account_lines", { account, ledger_index: "validated", limit: 400 }),
        queryXrplRpc("server_info", {}),
      ]);
      const acct = info?.account_data as { Balance?: string; OwnerCount?: number } | undefined;
      if (!acct) return ["Could not read your XRPL account " + account + "."];
      const vl = ((server?.info as { validated_ledger?: { reserve_base_xrp?: number; reserve_inc_xrp?: number } } | undefined)?.validated_ledger ?? {});
      const amtNum = Number(amountIn);
      const check = preflightXrplOffer({
        side: pair.side,
        amountIn: Number.isFinite(amtNum) && amtNum > 0 ? amtNum : 0,
        currencyLabel: pair.currencyLabel,
        xrpBalanceDrops: Number(acct.Balance ?? 0),
        ownerCount: Number(acct.OwnerCount ?? 0),
        reserveBaseXrp: Number(vl.reserve_base_xrp ?? 1),
        reserveIncXrp: Number(vl.reserve_inc_xrp ?? 0.2),
        lines: (lines?.lines ?? []) as Array<{ currency: string; account: string; balance: string }>,
        currency: pair.currency,
        issuer: pair.issuer,
      });
      const problems = [...check.problems];

      // RequireAuth: buying an issued token with no trust line yet fails (tecNO_AUTH) if the issuer requires authorization.
      if (pair.side === "sell_xrp") {
        const held = ((lines?.lines ?? []) as Array<{ currency: string; account: string }>).some((l) => l.account === pair.issuer);
        if (!held) {
          try {
            const issuerInfo = await queryXrplRpc("account_info", { account: pair.issuer, ledger_index: "validated" });
            const flags = (issuerInfo?.account_data as { Flags?: number } | undefined)?.Flags;
            if (issuerRequiresAuth(flags)) {
              problems.push(
                "The " + pair.currencyLabel + " issuer " + pair.issuer + " requires authorization (lsfRequireAuth) and your account has no authorized trust line, so buying it would fail with tecNO_AUTH.",
              );
            }
          } catch {
            // issuer lookup unavailable: simulate below still catches authorization failures when supported.
          }
        }
      }

      try {
        const sim = await queryXrplRpc("simulate", { tx_json: { ...unsignedOfferTx, Account: account } }, { returnErrors: true });
        const problem = describeSimulateResult(sim as Record<string, unknown> | undefined);
        if (problem) problems.push(problem);
      } catch (err) {
        // Network failure reaching public nodes: rely on the balance/trust-line/RequireAuth checks above.
        setStatusMsg("Ledger simulation unavailable (" + (err instanceof Error ? err.message : "network error") + "); used local balance, trust-line and reserve checks.");
      }
      return problems;
    } catch (err) {
      return ["Could not run XRPL pre-flight checks: " + (err instanceof Error ? err.message : "RPC error") + "."];
    }
  }

  async function startXrplPaperMirror() {
    setPaperBusy("mirror");
    setPaperMsg(null);
    setPaperErr(null);
    setPaperNeedsSignIn(false);
    let redirecting = false;
    try {
      const cap = Number(paperCapUsd);
      if (!Number.isFinite(cap) || cap <= 0) throw new Error("Enter a positive per-trade USD size.");
      const res = await walletFetch("/api/mirrors", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          alphaWallet: alphaAddress,
          chain: "xrpl",
          mode: "paper",
          allowedChains: ["xrpl"],
          perTradeCapUsd: cap,
          dailyCapUsd: Math.max(cap, cap * 4),
          userRatioPct: 100,
        }),
      });
      if (res.status === 401) {
        setPaperNeedsSignIn(true);
        return;
      }
      const json = (await res.json().catch(() => ({}))) as { mirror?: { id: string }; error?: string };
      if (!res.ok) throw new Error(json.error ?? "Could not start the XRPL paper mirror.");
      setPaperMsg(
        "Paper / Simulated — XRPL paper mirror " + (json.mirror?.id ?? "") + " is active for " + formatAddress(alphaAddress) +
          ". Opening your dashboard…",
      );
      // Take the user to the page that displays the new mirror.
      redirecting = true;
      setPaperRedirecting(true);
      router.push("/dashboard");
    } catch (err) {
      setPaperErr(err instanceof Error ? err.message : "Could not start the XRPL paper mirror.");
    } finally {
      if (!redirecting) setPaperBusy(null);
    }
  }

  async function simulateXrplPaperFill() {
    setPaperBusy("fill");
    setFillMsg(null);
    setFillErr(null);
    setFillNeedsSignIn(false);
    setPaperFill(null);
    try {
      if (!quote || !quoteMatchesInputs) throw new Error("Fetch a live XRPL quote for this pair and amount first.");
      if (!quoteFresh) throw new Error("The live quote is older than 60 seconds. Fetch a fresh live quote first.");
      if (quote.partial) throw new Error("The funded book depth cannot fill this size, so no paper fill is simulated.");
      const amt = Number(amountIn);
      const res = await walletFetch("/api/mirrors/xrpl-paper-fill", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          alphaWallet: alphaAddress,
          pairId: pair.id,
          amountIn: amt,
          estimatedOut: quote.estimatedOut,
          quoteSource: quote.source,
          slippagePct: paperSlippagePct,
        }),
      });
      if (res.status === 401) {
        setFillNeedsSignIn(true);
        return;
      }
      const json = (await res.json().catch(() => ({}))) as { execution?: PaperFillRecord; error?: string };
      if (!res.ok || !json.execution) throw new Error(json.error ?? "Could not record the XRPL paper fill.");
      setPaperFill(json.execution);
      setFillMsg("Paper / Simulated fill recorded. It appears under Recent mirror activity on your dashboard.");
    } catch (err) {
      setFillErr(err instanceof Error ? err.message : "Could not record the XRPL paper fill.");
    } finally {
      setPaperBusy(null);
    }
  }

  // The old Xaman detect/xapp path returned 404; the Xaman site root is the live download/open page.
  const xamanDeepLink = "https://xaman.app/";
  const inLabel = pair.side === "sell_xrp" ? "XRP" : pair.currencyLabel;
  const outLabel = pair.side === "sell_xrp" ? pair.currencyLabel : "XRP";

  const paperAmt = Number(amountIn);
  const paperCostUsd =
    quote && quoteMatchesInputs && paperAmt > 0
      ? ((pair.side === "sell_xrp" ? paperAmt * quote.effectiveRate : paperAmt) * PAPER_SIM_COST_BPS) / 10_000
      : null;

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-border bg-surface p-4" data-testid="xrpl-mode-toggle">
        <p className="text-xs uppercase tracking-wide text-muted">XRPL copy mode</p>
        <div className="mt-2 flex flex-wrap gap-2" role="radiogroup" aria-label="XRPL copy mode">
          <button
            type="button"
            role="radio"
            aria-checked={tradeMode === "paper"}
            onClick={() => setTradeMode("paper")}
            className={"rounded-lg border px-4 py-2 text-sm " + (tradeMode === "paper" ? "border-accent bg-accent/10 text-accent" : "border-border text-muted")}
          >
            Paper (Simulated)
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={tradeMode === "live"}
            onClick={() => setTradeMode("live")}
            className={"rounded-lg border px-4 py-2 text-sm " + (tradeMode === "live" ? "border-accent bg-accent/10 text-accent" : "border-border text-muted")}
          >
            Live (Client-Signed XRPL)
          </button>
        </div>
        <p className="mt-2 text-xs text-muted">
          {tradeMode === "paper"
            ? "Paper mode needs no Crossmark, GemWallet, or Xaman connection. " + XRPL_PAPER_LABEL + "."
            : "Live mode builds an unsigned XRPL OfferCreate that you sign yourself in Crossmark, GemWallet, or Xaman."}
        </p>
      </div>

      {tradeMode === "paper" && (
        <div className="rounded-2xl border border-accent/40 bg-surface p-6 space-y-5" data-testid="xrpl-paper-panel">
          <div>
            <p className="text-xs uppercase tracking-wide text-accent">XRPL paper trading</p>
            <h2 className="mt-1 text-lg font-semibold">Paper trade this XRPL alpha wallet</h2>
            <p className="mt-1 text-xs text-amber-300">{XRPL_PAPER_LABEL}. No wallet connection, signature, or funds required.</p>
          </div>

          <div className="rounded-xl border border-border/70 bg-surface-2 p-4 space-y-3">
            <h3 className="text-sm font-semibold">1. Start an automated XRPL paper mirror</h3>
            <div className="grid gap-4 sm:grid-cols-3">
              <label className="block text-xs space-y-1">
                <span className="text-muted">Per-trade size (USD)</span>
                <input type="number" min="1" step="1" value={paperCapUsd} onChange={(e) => setPaperCapUsd(e.target.value)}
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm" />
              </label>
              <label className="block text-xs space-y-1">
                <span className="text-muted">Reference size (XRP)</span>
                <input type="number" min="1" step="1" value={paperSizeXrp} onChange={(e) => setPaperSizeXrp(e.target.value)}
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm" />
              </label>
              <label className="block text-xs space-y-1">
                <span className="text-muted">Slippage guardrail (%)</span>
                <select value={paperSlippagePct} onChange={(e) => setPaperSlippagePct(Number(e.target.value))}
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm">
                  <option value={0.5}>0.5%</option>
                  <option value={1}>1.0%</option>
                  <option value={3}>3.0%</option>
                </select>
              </label>
            </div>
            <button type="button" disabled={paperBusy !== null || paperRedirecting} onClick={startXrplPaperMirror}
              className="rounded-xl bg-accent px-5 py-2 text-sm font-medium text-accent-foreground hover:bg-accent/90 disabled:opacity-50">
              {paperRedirecting ? "Opening dashboard…" : paperBusy === "mirror" ? "Starting paper mirror…" : "Start Automated XRPL Paper Mirror"}
            </button>
            <div className="space-y-2 empty:hidden" data-testid="xrpl-paper-mirror-feedback" aria-live="polite">
              {paperNeedsSignIn && <PaperInlineSignIn onSignedIn={() => void startXrplPaperMirror()} />}
              {paperMsg && (
                <p className="text-xs text-emerald-400" data-testid="xrpl-paper-mirror-status">
                  {paperMsg} <Link href="/dashboard" className="text-accent hover:underline">View on dashboard →</Link>
                </p>
              )}
              {paperErr && <p className="text-xs text-red-400" role="alert" data-testid="xrpl-paper-mirror-error">{paperErr}</p>}
            </div>
            <p className="text-xs text-muted">Paper / Simulated — the keeper records simulated fills for queued XRPL trades from {formatAddress(alphaAddress)}, priced at the live XRP/USD price and marked to market.</p>
          </div>

          <div className="rounded-xl border border-border/70 bg-surface-2 p-4 space-y-3">
            <h3 className="text-sm font-semibold">2. Simulate an instant paper fill from the live XRPL DEX quote</h3>
            <div className="grid gap-4 sm:grid-cols-3">
              <label className="block text-xs space-y-1">
                <span className="text-muted">XRPL DEX / AMM pair</span>
                <select value={pairId} onChange={(e) => { setPairId(e.target.value); setQuote(null); }}
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm">
                  {XRPL_PAIRS.map((p) => (<option key={p.id} value={p.id}>{p.label}</option>))}
                </select>
              </label>
              <label className="block text-xs space-y-1">
                <span className="text-muted">Paper input amount ({pair.side === "sell_xrp" ? "XRP" : pair.currencyLabel})</span>
                <input type="number" min="1" step="1" value={amountIn} onChange={(e) => setAmountIn(e.target.value)}
                  className="w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm" />
              </label>
              <div className="flex items-end">
                <button type="button" disabled={quoteLoading} onClick={fetchLiveXrplQuote}
                  className="rounded-xl border border-accent/50 px-4 py-2 text-sm text-accent hover:bg-accent/10 disabled:opacity-50">
                  {quoteLoading ? "Fetching XRPL book_offers / amm_info…" : "Preview Live XRPL Quote"}
                </button>
              </div>
            </div>
            {quote && quoteMatchesInputs && (
              <div className="rounded-lg border border-border/60 bg-surface p-3 text-xs space-y-1.5" data-testid="xrpl-paper-quote">
                <div className="flex justify-between"><span className="text-muted">Pair</span><span className="font-mono">{pair.label}</span></div>
                <div className="flex justify-between"><span className="text-muted">Paper input</span><span className="font-mono">{paperAmt} {inLabel}</span></div>
                <div className="flex justify-between"><span className="text-muted">Estimated output ({quote.source})</span>
                  <span className="font-mono font-semibold text-accent">{quote.estimatedOut.toFixed(4)} {outLabel}</span></div>
                <div className="flex justify-between"><span className="text-muted">Simulated fee + slippage (0.30%)</span>
                  <span className="font-mono">{paperCostUsd === null ? "—" : paperCostUsd.toFixed(4) + " " + outLabel}</span></div>
                <div className="flex justify-between"><span className="text-muted">Slippage guardrail</span><span className="font-mono">{paperSlippagePct}%</span></div>
                {quote.partial && <p className="text-red-400">{quote.warning}</p>}
                {!quoteFresh && <p className="text-amber-300">Quote is older than 60 seconds; refresh it before simulating a paper fill.</p>}
              </div>
            )}
            <button type="button"
              disabled={paperBusy !== null || !quoteFresh || !!quote?.partial}
              onClick={simulateXrplPaperFill}
              className="rounded-xl bg-accent px-5 py-2 text-sm font-medium text-accent-foreground hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50">
              {paperBusy === "fill" ? "Recording paper fill…" : "Simulate Instant Paper Fill"}
            </button>
            {paperFill && (
              <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/5 p-3 text-xs space-y-1" data-testid="xrpl-paper-fill">
                <p className="font-semibold text-emerald-400">{XRPL_PAPER_LABEL}</p>
                <p>Fill {paperFill.id}: ${paperFill.tradeUsd.toFixed(2)} simulated · entry XRP/USD {paperFill.entryPriceUsd ?? "unavailable"} ({paperFill.priceSource ?? "n/a"})</p>
                <p>Opening paper PnL: {paperFill.pnlUsd >= 0 ? "+" : ""}${paperFill.pnlUsd.toFixed(2)} (after the simulated 0.30% cost)</p>
              </div>
            )}

            <div className="space-y-2 empty:hidden" data-testid="xrpl-paper-fill-feedback" aria-live="polite">
              {fillNeedsSignIn && <PaperInlineSignIn onSignedIn={() => void simulateXrplPaperFill()} />}
              {fillMsg && (
                <p className="text-xs text-emerald-400">
                  {fillMsg} <Link href="/dashboard" className="text-accent hover:underline">View on dashboard →</Link>
                </p>
              )}
              {fillErr && <p className="text-xs text-red-400" role="alert">{fillErr}</p>}
              {errorMsg && <p className="text-xs text-red-400">{errorMsg}</p>}
            </div>
          </div>
        </div>
      )}

      {tradeMode === "live" && (<>
      <div className="rounded-2xl border border-border bg-surface p-6 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-xs uppercase tracking-wide text-accent">Non-custodial XRPL DEX copy &amp; signing</p>
            <h2 className="mt-1 text-lg font-semibold">Sign XRPL mirrors natively with Crossmark, GemWallet, or Xaman</h2>
          </div>
          {connectedWallet && (
            <span className="rounded-lg border border-accent/40 bg-accent/10 px-3 py-1.5 font-mono text-xs text-accent">
              {connectedWallet.provider}: {formatAddress(connectedWallet.address)}
            </span>
          )}
        </div>

        <p className="text-xs text-muted">
          XRPL uses native ledger transactions (<code className="font-mono">OfferCreate</code> / <code className="font-mono">Payment</code>), not EVM smart contracts. Connect your XRPL wallet below to preview live <code className="font-mono">book_offers</code> / <code className="font-mono">amm_info</code> quotes and sign client-side. AlphaMirror never holds your XRPL seed or keys.
        </p>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={connectCrossmark}
            className="rounded-xl border border-accent/50 bg-accent/10 px-4 py-2 text-xs font-medium text-accent hover:bg-accent/20"
          >
            Connect Crossmark
          </button>
          <button
            type="button"
            onClick={connectGemWallet}
            className="rounded-xl border border-border px-4 py-2 text-xs font-medium text-foreground hover:bg-surface-2"
          >
            Connect GemWallet
          </button>
          <button
            type="button"
            onClick={() => setShowXamanPanel((v) => !v)}
            className="rounded-xl border border-border px-4 py-2 text-xs font-medium text-foreground hover:bg-surface-2"
          >
            Xaman (Xumm) Mobile Sign
          </button>
        </div>

        <div className="grid gap-4 sm:grid-cols-3 pt-2">
          <label className="block text-xs space-y-1">
            <span className="text-muted">XRPL DEX / AMM pair</span>
            <select
              value={pairId}
              onChange={(e) => {
                setPairId(e.target.value);
                setQuote(null);
              }}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            >
              {XRPL_PAIRS.map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
            </select>
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted">Amount ({pair.side === "sell_xrp" ? "XRP" : pair.currencyLabel})</span>
            <input
              type="number"
              min="1"
              step="1"
              value={amountIn}
              onChange={(e) => setAmountIn(e.target.value)}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            />
          </label>
          <label className="block text-xs space-y-1">
            <span className="text-muted">Slippage guardrail (%)</span>
            <select
              value={slippagePct}
              onChange={(e) => setSlippagePct(Number(e.target.value))}
              className="w-full rounded-lg border border-border bg-surface-2 px-3 py-2 text-sm"
            >
              <option value={0.5}>0.5%</option>
              <option value={1}>1.0%</option>
              <option value={3}>3.0%</option>
            </select>
          </label>
        </div>

        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            disabled={quoteLoading}
            onClick={fetchLiveXrplQuote}
            className="rounded-xl border border-accent/50 px-4 py-2 text-sm text-accent hover:bg-accent/10 disabled:opacity-50"
          >
            {quoteLoading ? "Fetching XRPL book_offers / amm_info…" : "Preview Live XRPL Quote"}
          </button>
          <button
            type="button"
            disabled={busy || !canSign}
            onClick={signWithConnectedXrplWallet}
            title={signBlockedReason ?? undefined}
            className="rounded-xl bg-accent px-5 py-2 text-sm font-medium text-accent-foreground hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? "Awaiting wallet signature…" : "Mirror Now (Sign XRPL OfferCreate)"}
          </button>
        </div>

        {signBlockedReason && (
          <p className="text-xs text-amber-300" data-testid="xrpl-sign-blocked">{signBlockedReason}</p>
        )}
        {statusMsg && (
          <p className={`text-xs ${resultTone === "success" ? "text-emerald-400" : resultTone === "error" ? "text-red-400" : "text-muted"}`}>{statusMsg}</p>
        )}
        {errorMsg && <p className="text-xs text-red-400">{errorMsg}</p>}

        {quote && quoteMatchesInputs && (
          <div className="rounded-xl border border-border/70 bg-surface-2 p-4 text-xs space-y-1.5">
            <div className="flex justify-between">
              <span className="text-muted">Quote source (validated ledger{quote.validatedLedger ? " #" + quote.validatedLedger : ""})</span>
              <span className="font-mono">
                {quote.source === "book_offers"
                  ? "book_offers (" + quote.offersUsed + " of " + quote.offerCount + " funded offers used)"
                  : "amm_info (no funded book depth)"}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted">Estimated receive (walked funded depth for your size)</span>
              <span className="font-mono font-semibold text-accent">
                {quote.estimatedOut.toFixed(4)} {outLabel}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted">Effective fill price</span>
              <span className="font-mono">
                {quote.effectiveRate.toFixed(6)} {outLabel} per {inLabel}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted">Slippage vs mid</span>
              <span className="font-mono">
                {quote.slippageVsMid === null
                  ? "n/a (mid unavailable or partial fill)"
                  : (quote.slippageVsMid * 100).toFixed(3) + "%" + (quote.mid ? " (mid " + quote.mid.toFixed(6) + ")" : "")}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted">Min receive ({slippagePct}% slippage guardrail)</span>
              <span className="font-mono">
                {(quote.estimatedOut * (1 - slippagePct / 100)).toFixed(4)} {outLabel}
              </span>
            </div>
            {quote.ammPoolNote && <p className="text-muted">{quote.ammPoolNote}</p>}
            {quote.inputDepth !== undefined && (
              <p className="text-muted">
                Funded book depth (top {BOOK_DEPTH_LIMIT} offers): {quote.inputDepth.toFixed(4)} {inLabel}
                {quote.unfundedOffers ? " · ignored " + quote.unfundedOffers + " unfunded offer(s)" : ""}
              </p>
            )}
            {quote.warning && <p className={quote.partial ? "text-red-400" : "text-amber-300"}>{quote.warning}</p>}
            {!quoteFresh && <p className="text-amber-300">Quote is older than 60 seconds; refresh it before signing.</p>}
          </div>
        )}

        <details className="rounded-xl border border-border/60 bg-surface-2 p-3 text-xs" open={showXamanPanel}>
          <summary className="cursor-pointer font-medium text-foreground">
            Unsigned XRPL OfferCreate payload preview &amp; Xaman (Xumm) signing
          </summary>
          {!canSign && (
            <p className="mt-2 text-amber-300">
              {signBlockedReason} The preview below has no minimum output until a live quote is loaded.
            </p>
          )}
          {canSign && (
            <p className="mt-2 text-muted">
              {quote?.validatedLedger
                ? "LastLedgerSequence is set to validated ledger #" + quote.validatedLedger + " + " + LAST_LEDGER_OFFSET + " = " + (quote.validatedLedger + LAST_LEDGER_OFFSET) + ", so the offer expires if it is not validated within about " + LAST_LEDGER_OFFSET + " ledgers (~1 minute)."
                : "LastLedgerSequence could not be read; let Xaman autofill it before signing."}
            </p>
          )}
          <pre className="mt-2 overflow-x-auto rounded-lg bg-black/40 p-3 font-mono text-[11px] text-emerald-300">
            {JSON.stringify(unsignedOfferTx, null, 2)}
          </pre>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={!canSign}
              onClick={() => {
                if (!canSign) {
                  setErrorMsg(signBlockedReason ?? "Fetch a live XRPL quote before copying.");
                  return;
                }
                navigator.clipboard?.writeText(JSON.stringify(unsignedOfferTx, null, 2));
                showResult("Copied unsigned XRPL OfferCreate JSON to clipboard.", "info");
              }}
              className="rounded-lg border border-border px-3 py-1.5 text-xs hover:bg-surface disabled:cursor-not-allowed disabled:opacity-50"
            >
              Copy Unsigned Payload JSON
            </button>
            <a
              href={xamanDeepLink}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-lg border border-accent/40 px-3 py-1.5 text-xs text-accent hover:bg-accent/10"
            >
              Open Xaman (Xumm) ↗
            </a>
          </div>
        </details>
      </div>

      <div className="rounded-2xl border border-border bg-surface p-6 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Queued XRPL Mirror Signals</h3>
          <Link href="/dashboard" className="text-xs text-accent hover:underline">
            Dashboard →
          </Link>
        </div>
        {signals.length === 0 ? (
          <p className="text-xs text-muted">
            No queued XRPL signals for {formatAddress(alphaAddress)} right now. Use the live XRPL OfferCreate panel above to execute a client-signed mirror anytime.
          </p>
        ) : (
          <ul className="divide-y divide-border/50 text-xs">
            {signals.map((sig, i) => (
              <li key={sig.txHash || sig.id || i} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                <div>
                  <p className="font-medium">
                    {sig.txType || "OfferCreate"} · <span className="font-mono text-muted">{formatAddress(sig.alphaWallet)}</span>
                  </p>
                  <p className="text-muted">
                    {sig.detail || (sig.ledgerSeq ? `Ledger #${sig.ledgerSeq}` : "XRPL DEX signal")}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy || !canSign}
                  onClick={signWithConnectedXrplWallet}
                  title={signBlockedReason ?? undefined}
                  className="rounded-lg border border-accent/40 px-3 py-1.5 text-xs font-medium text-accent hover:bg-accent/10 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Mirror Now (Sign)
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      </>)}
    </div>
  );
}

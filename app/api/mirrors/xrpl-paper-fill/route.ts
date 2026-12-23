import { z } from "zod";
import { addExecution, listMirrors, upsertMirror } from "@/lib/storage";
import { XRPL_ADDRESS_RE } from "@/lib/validation";
import { authError, getAuthenticatedSession } from "@/lib/wallet-auth";
import type { MirrorConfig, MirrorExecution } from "@/lib/types";
import {
  PAPER_COST_BPS,
  assetKey,
  estimatedPaperCostUsd,
  fetchPaperPrices,
  paperAssetFor,
  paperEntryFields,
  priceSourceOf,
} from "@/workers/paper-pnl.mjs";

/**
 * Records an instant XRPL paper fill simulated from a live book_offers / amm_info quote.
 * Paper / Simulated only: nothing is signed or submitted to the XRP Ledger.
 * The entry price is always looked up server-side (Alchemy Prices XRP, fallback XRPL DEX XRP/RLUSD);
 * client-supplied prices are ignored.
 */

const XRPL_PAPER_LABEL = "Paper / Simulated — no on-chain XRPL transaction";


const PAIRS: Record<string, { side: "sell_xrp" | "buy_xrp"; currencyLabel: string; label: string }> = {
  "xrp-rlusd": { side: "sell_xrp", currencyLabel: "RLUSD", label: "XRP → RLUSD" },
  "xrp-usd-bitstamp": { side: "sell_xrp", currencyLabel: "USD", label: "XRP → USD (Bitstamp)" },
  "xrp-usdc": { side: "sell_xrp", currencyLabel: "USDC", label: "XRP → USDC" },
  "rlusd-xrp": { side: "buy_xrp", currencyLabel: "RLUSD", label: "RLUSD → XRP" },
};

const bodySchema = z.object({
  alphaWallet: z.string().trim().regex(XRPL_ADDRESS_RE),
  pairId: z.enum(["xrp-rlusd", "xrp-usd-bitstamp", "xrp-usdc", "rlusd-xrp"]),
  amountIn: z.number().finite().positive().max(1_000_000_000),
  estimatedOut: z.number().finite().nonnegative().optional(),
  quoteSource: z.enum(["book_offers", "amm_info"]).optional(),
  slippagePct: z.number().finite().min(0).max(50).optional(),
  mirrorId: z.string().trim().min(1).max(120).optional(),
});

function error(message: string, status: number) {
  return Response.json({ error: message }, { status, headers: { "Cache-Control": "private, no-store" } });
}

function round(value: number, digits: number) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export async function POST(request: Request) {
  const session = await getAuthenticatedSession(request).catch(authError);
  if (!session || session instanceof Response) return error("Unauthorized", 401);

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return error("Invalid XRPL paper fill request", 400);
  const body = parsed.data;
  const pair = PAIRS[body.pairId];

  const mirrors = await listMirrors(session.sub);
  let mirror = mirrors.find((m) =>
    m.mode === "paper" && m.status === "active" && m.alphaWallet === body.alphaWallet &&
    (m.allowedChains ?? []).includes("xrpl") && (!body.mirrorId || m.id === body.mirrorId));
  let createdMirror = false;
  if (!mirror) {
    const fresh: MirrorConfig = {
      id: "mirror-" + crypto.randomUUID(),
      userAddress: session.sub,
      alphaWallet: body.alphaWallet,
      status: "active",
      mode: "paper",
      perTradeCapUsd: 500,
      dailyCapUsd: 2000,
      userRatioPct: 10,
      allowedChains: ["xrpl"],
      denylistTokens: [],
      createdAt: new Date().toISOString(),
    };
    const saved = await upsertMirror(fresh);
    if (!saved) return error("Forbidden", 403);
    mirror = saved;
    createdMirror = true;
  }

  const asset = paperAssetFor({}, "xrpl");
  const prices = await fetchPaperPrices([asset], process.env.ALCHEMY_API_KEY);
  const xrpUsd: number | null = prices.get(assetKey(asset)) ?? null;

  // Sell XRP: input is XRP, valued at the live XRP/USD price.
  // Buy XRP: input is a USD stablecoin (RLUSD), so the input amount is already USD.
  const tradeUsd = pair.side === "sell_xrp"
    ? (xrpUsd !== null ? round(body.amountIn * xrpUsd, 2) : 0)
    : round(body.amountIn, 2);

  const fields = paperEntryFields({
    tradeUsd,
    asset,
    priceUsd: xrpUsd,
    priceSource: priceSourceOf(prices, asset),
  });

  const execution = {
    id: "ex-xrpl-paper-" + crypto.randomUUID().slice(0, 12),
    mirrorId: mirror.id,
    userAddress: session.sub,
    alphaWallet: body.alphaWallet,
    chain: "xrpl",
    mode: "paper",
    queueId: "manual-xrpl-paper",
    tradeUsd,
    platformFeeUsd: 0,
    timestamp: new Date().toISOString(),
    status: "simulated",
    ...fields,
    source: "manual-xrpl-paper-fill",
    paperLabel: XRPL_PAPER_LABEL,
    xrplPair: pair.label,
    xrplSide: pair.side,
    amountIn: body.amountIn,
    amountInAsset: pair.side === "sell_xrp" ? "XRP" : pair.currencyLabel,
    ...(body.estimatedOut !== undefined ? { estimatedOut: body.estimatedOut } : {}),
    ...(body.estimatedOut !== undefined
      ? { estimatedOutAsset: pair.side === "sell_xrp" ? pair.currencyLabel : "XRP" }
      : {}),
    ...(body.quoteSource ? { quoteSource: body.quoteSource } : {}),
    simulatedCostBps: PAPER_COST_BPS,
    simulatedCostUsd: estimatedPaperCostUsd(tradeUsd),
  } as MirrorExecution & Record<string, unknown>;

  await addExecution(execution);
  return Response.json(
    { execution, mirror, createdMirror, xrpUsd, label: XRPL_PAPER_LABEL },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

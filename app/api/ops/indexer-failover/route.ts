import { z } from "zod";
import { getDataContext, readDataJson, writeDataJson } from "@/lib/data-adapter";
import { LEADERBOARD_KV_KEYS, WINDOW_DAYS } from "@/lib/indexer/constants";
import { walletEnrichCacheKey, WALLET_ENRICH_TTL_SECONDS } from "@/lib/indexer/wallet-cache";
import {
  KV_FAILOVER_STATE,
  evmScoredAt,
  normalizeRunnerState,
  recordPi17Success,
  shouldPi17TakeOver,
} from "@/lib/indexer/shared/failover-state.mjs";
import type { LeaderboardEliteStore, LeaderboardMeta } from "@/lib/indexer/storage";
import type { EliteWallet, Window } from "@/lib/types";
import { EVM_ADDRESS_RE, SOLANA_ADDRESS_RE, TRON_ADDRESS_RE, XRPL_ADDRESS_RE } from "@/lib/validation";
import { isOpsAdmin } from "@/lib/wallet-auth";

const candidateSchema = z.object({
  address: z.union([
    z.string().regex(EVM_ADDRESS_RE),
    z.string().regex(SOLANA_ADDRESS_RE),
    z.string().regex(XRPL_ADDRESS_RE),
    z.string().regex(TRON_ADDRESS_RE),
  ]),
  chains: z.array(z.string().trim().min(1)).min(1).max(10),
  lastSeen: z.number().optional(),
  source: z.string().optional(),
});
type Candidate = z.infer<typeof candidateSchema>;

const walletList = z.array(z.unknown());
const payloadSchema = z.object({
  candidates: z.array(candidateSchema).max(500).optional(),
  elite: z.object({
    scoredAt: z.string().optional(),
    byWindow: z.object({ "30d": walletList, "90d": walletList, "180d": walletList }),
    wallets: walletList,
  }).optional(),
  mergeElite: z.boolean().optional(),
  enrichments: z.array(z.object({
    address: z.string().regex(EVM_ADDRESS_RE),
    chains: z.array(z.string().trim().min(1)).min(1).max(10),
    enrichment: z.object({
      address: z.string(),
      activity: z.array(z.unknown()),
      swapActivity: z.array(z.unknown()),
      totalTxCount: z.number(),
      recentTransferCount: z.number(),
      dexSwapCount: z.number(),
      live: z.boolean(),
      swapErrors: z.array(z.string()),
    }),
  })).max(100).optional(),
  mode: z.enum(["discovery", "full", "smoke", "xrpl", "tron"]).default("discovery"),
  reason: z.string().max(240).optional(),
  stats: z.record(z.string(), z.unknown()).optional(),
});

function normalizeAddressKey(address: string): string {
  return EVM_ADDRESS_RE.test(address) ? address.toLowerCase() : address;
}

function mergeCandidates(existing: Candidate[], incoming: Candidate[]) {
  const rows = new Map<string, Candidate>();
  function merge(row: Candidate) {
    const address = normalizeAddressKey(row.address);
    const previous = rows.get(address);
    rows.set(address, {
      ...previous,
      ...row,
      address,
      chains: [...new Set([...(previous?.chains ?? []), ...row.chains])],
      lastSeen: Math.max(previous?.lastSeen ?? 0, row.lastSeen ?? 0),
    });
  }
  existing.forEach(merge);
  const known = new Set(rows.keys());
  incoming.forEach(merge);
  const merged = [...rows.values()]
    .sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))
    .slice(0, 600);
  const candidatesAdded = merged.filter(row => !known.has(row.address)).length;
  return { merged, candidatesAdded };
}

function mergeEliteList(existing: EliteWallet[], incoming: EliteWallet[], maxItems = 40): EliteWallet[] {
  const map = new Map<string, EliteWallet>();
  for (const w of existing) {
    if (w && typeof w.address === "string") {
      map.set(normalizeAddressKey(w.address), w);
    }
  }
  for (const w of incoming) {
    if (w && typeof w.address === "string") {
      map.set(normalizeAddressKey(w.address), w);
    }
  }
  return [...map.values()].slice(0, maxItems);
}

async function readState() {
  return normalizeRunnerState(await readDataJson(KV_FAILOVER_STATE, null));
}

async function readLeaderboard() {
  const [meta, candidates, elite] = await Promise.all([
    readDataJson<LeaderboardMeta | null>(LEADERBOARD_KV_KEYS.meta, null),
    readDataJson<Candidate[]>(LEADERBOARD_KV_KEYS.candidates, []),
    readDataJson<LeaderboardEliteStore | null>(LEADERBOARD_KV_KEYS.elite, null),
  ]);
  return { meta, candidates: Array.isArray(candidates) ? candidates : [], elite };
}

export async function GET(request: Request) {
  if (!await isOpsAdmin(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const [state, { meta, candidates }] = await Promise.all([readState(), readLeaderboard()]);
  // Keep scoredAt as the public leaderboard timestamp. Takeover uses the EVM
  // score time so XRPL/TRON merges cannot keep pi17 in standby.
  const scoredAt = meta?.scoredAt ?? null;
  const evmScored = evmScoredAt(meta);
  const decision = shouldPi17TakeOver(state, evmScored);
  return Response.json({
    ok: true,
    state,
    scoredAt,
    evmScoredAt: evmScored,
    candidateCount: candidates.length,
    shouldPi17Run: decision.shouldRun,
    decisionReason: decision.reason,
  });
}

export async function POST(request: Request) {
  if (!await isOpsAdmin(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const parsed = payloadSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: "Invalid payload", issues: parsed.error.issues }, { status: 400 });
  }

  const { candidates = [], elite, mergeElite, mode } = parsed.data;
  const { meta, candidates: existing, elite: existingElite } = await readLeaderboard();
  const { merged, candidatesAdded } = candidates.length
    ? mergeCandidates(existing, candidates)
    : { merged: existing, candidatesAdded: 0 };
  if (candidates.length) {
    await writeDataJson(LEADERBOARD_KV_KEYS.candidates, merged);
  }
  if (elite) {
    const scoredAt = elite.scoredAt ?? new Date().toISOString();
    const shouldMerge = Boolean(mergeElite) || mode === "xrpl" || mode === "tron";
    const windows: Window[] = ["30d", "90d", "180d"];
    const nextByWindow: Record<Window, EliteWallet[]> = {
      "30d": [],
      "90d": [],
      "180d": [],
    };
    for (const w of windows) {
      const inc = (elite.byWindow[w] ?? []) as EliteWallet[];
      nextByWindow[w] = shouldMerge && existingElite?.byWindow?.[w]
        ? mergeEliteList(existingElite.byWindow[w], inc, 80)
        : inc;
    }
    const incWallets = (elite.wallets ?? []) as EliteWallet[];
    const nextWallets = shouldMerge && existingElite?.wallets
      ? mergeEliteList(existingElite.wallets, incWallets, 120)
      : incWallets;

    await writeDataJson(LEADERBOARD_KV_KEYS.elite, {
      scoredAt,
      byWindow: nextByWindow,
      wallets: nextWallets,
    });
    await writeDataJson(LEADERBOARD_KV_KEYS.meta, {
      ...meta,
      scoredAt,
      evmScoredAt: mode === "full" ? scoredAt : meta?.evmScoredAt,
      walletsTracked: merged.length,
      eliteCount: nextWallets.length,
      eliteByWindow: {
        "30d": nextByWindow["30d"].length,
        "90d": nextByWindow["90d"].length,
        "180d": nextByWindow["180d"].length,
      },
      source: "indexer-live",
    });
  } else if (candidates.length && meta) {
    await writeDataJson(LEADERBOARD_KV_KEYS.meta, { ...meta, walletsTracked: merged.length });
  }

  const { kv } = await getDataContext();
  let enrichmentsWritten = 0;
  if (kv) {
    const incomingEnrichments = parsed.data.enrichments ?? [];
    if (incomingEnrichments.length > 0) {
      const cachedAt = Date.now();
      await Promise.all(
        incomingEnrichments.map(async (item) => {
          const key = walletEnrichCacheKey(item.address, item.chains as import("@/lib/types").Chain[]);
          await kv.put(key, JSON.stringify({ cachedAt, data: item.enrichment }), {
            expirationTtl: WALLET_ENRICH_TTL_SECONDS,
          });
          enrichmentsWritten += 1;
        }),
      );
    }
    await Promise.allSettled(Object.keys(WINDOW_DAYS).map(async window =>
      kv.delete?.(`leaderboard-cache:${window}`),
    ));
  }

  const currentState = await readState();
  const nextState = mode === "xrpl" ? currentState : recordPi17Success(currentState);
  if (mode !== "xrpl") {
    await writeDataJson(KV_FAILOVER_STATE, nextState);
  }

  return Response.json({
    ok: true, mode, candidatesTotal: merged.length, candidatesAdded,
    eliteUpdated: Boolean(elite), enrichmentsWritten, state: nextState,
  });
}

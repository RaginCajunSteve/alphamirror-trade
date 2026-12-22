import { z } from "zod";
import { getDataContext, readDataJson, writeDataJson } from "@/lib/data-adapter";
import { LEADERBOARD_KV_KEYS, WINDOW_DAYS } from "@/lib/indexer/constants";
import {
  KV_FAILOVER_STATE,
  normalizeRunnerState,
  recordPi17Success,
  shouldPi17TakeOver,
} from "@/lib/indexer/shared/failover-state.mjs";
import type { LeaderboardMeta } from "@/lib/indexer/storage";
import { isOpsAdmin } from "@/lib/wallet-auth";

const evm = /^0x[0-9a-fA-F]{40}$/;
const solana = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const candidateSchema = z.object({
  address: z.union([z.string().regex(evm), z.string().regex(solana)]),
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
  mode: z.enum(["discovery", "full", "smoke"]).default("discovery"),
  reason: z.string().max(240).optional(),
  stats: z.record(z.string(), z.unknown()).optional(),
});

function mergeCandidates(existing: Candidate[], incoming: Candidate[]) {
  const rows = new Map<string, Candidate>();
  function merge(row: Candidate) {
    const address = evm.test(row.address) ? row.address.toLowerCase() : row.address;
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

async function readState() {
  return normalizeRunnerState(await readDataJson(KV_FAILOVER_STATE, null));
}

async function readLeaderboard() {
  const [meta, candidates] = await Promise.all([
    readDataJson<LeaderboardMeta | null>(LEADERBOARD_KV_KEYS.meta, null),
    readDataJson<Candidate[]>(LEADERBOARD_KV_KEYS.candidates, []),
  ]);
  return { meta, candidates: Array.isArray(candidates) ? candidates : [] };
}

export async function GET(request: Request) {
  if (!await isOpsAdmin(request)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const [state, { meta, candidates }] = await Promise.all([readState(), readLeaderboard()]);
  const scoredAt = meta?.scoredAt ?? null;
  const decision = shouldPi17TakeOver(state, scoredAt);
  return Response.json({
    ok: true,
    state,
    scoredAt,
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

  const { candidates = [], elite, mode } = parsed.data;
  const { meta, candidates: existing } = await readLeaderboard();
  const { merged, candidatesAdded } = candidates.length
    ? mergeCandidates(existing, candidates)
    : { merged: existing, candidatesAdded: 0 };
  if (candidates.length) {
    await writeDataJson(LEADERBOARD_KV_KEYS.candidates, merged);
  }
  if (elite) {
    const scoredAt = elite.scoredAt ?? new Date().toISOString();
    await writeDataJson(LEADERBOARD_KV_KEYS.elite, { ...elite, scoredAt });
    await writeDataJson(LEADERBOARD_KV_KEYS.meta, {
      ...meta,
      scoredAt,
      walletsTracked: merged.length,
      eliteCount: elite.wallets.length,
      eliteByWindow: {
        "30d": elite.byWindow["30d"].length,
        "90d": elite.byWindow["90d"].length,
        "180d": elite.byWindow["180d"].length,
      },
      source: "indexer-live",
    });
  } else if (candidates.length && meta) {
    await writeDataJson(LEADERBOARD_KV_KEYS.meta, { ...meta, walletsTracked: merged.length });
  }

  const { kv } = await getDataContext();
  if (kv) {
    await Promise.allSettled(Object.keys(WINDOW_DAYS).map(async window =>
      kv.delete?.(`leaderboard-cache:${window}`),
    ));
  }
  const nextState = recordPi17Success(await readState());
  await writeDataJson(KV_FAILOVER_STATE, nextState);
  return Response.json({
    ok: true, mode, candidatesTotal: merged.length, candidatesAdded,
    eliteUpdated: Boolean(elite), state: nextState,
  });
}

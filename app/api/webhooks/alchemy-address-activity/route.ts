/**
 * Alchemy Address Activity webhook receiver.
 *
 * Signing keys are per webhook. Configure one or more of:
 *   ALCHEMY_WEBHOOK_SIGNING_KEY                 fallback for a single webhook
 *   ALCHEMY_WEBHOOK_SIGNING_KEY_<NETWORK>       e.g. ALCHEMY_WEBHOOK_SIGNING_KEY_ETH_MAINNET
 *   ALCHEMY_WEBHOOK_SIGNING_KEYS                JSON map of network or webhook id to key
 * Optional:
 *   ALCHEMY_NOTIFY_AUTH_TOKEN    Notify API token, used only if address sync is added later
 *
 * This route does not create live Alchemy webhooks.
 */
import { NextRequest, NextResponse } from "next/server";
import { getDataContext } from "@/lib/data-adapter";
import {
  alchemyWebhookChain,
  alchemyWebhookSigningKeys,
  verifyAlchemySignatureAny,
  webhookEventIds,
} from "@/lib/alchemy-webhook";
import { LEADERBOARD_KV_KEYS } from "@/lib/indexer/constants";
import { buildWebhookQueueEntries } from "@/lib/mirror-queue-dedupe.mjs";
import { scheduleKeeperTrigger } from "@/lib/keeper-trigger";

const QUEUE_LIMIT = 100;

const DEDUPE_PREFIX = "alchemy-webhook:";
const DEDUPE_TTL = 7 * 24 * 3600;

type MirrorRow = {
  alphaWallet?: string;
  status?: string;
  allowedChains?: string[];
};

type QueueRow = {
  chain?: string;
  alphaWallet?: string;
  alphaTxHash?: string;
  txHash?: string;
  txHashes?: string[];
  [key: string]: unknown;
};

type CandidateRow = {
  address?: string;
  chains?: string[];
  lastSeen?: number;
  source?: string;
};

type EliteWalletRow = {
  address?: string;
  chainsActive?: string[];
};

type EliteStore = {
  wallets?: EliteWalletRow[];
  byWindow?: Record<string, EliteWalletRow[]>;
};

function trackedAddresses(candidates: CandidateRow[], elite: EliteStore | null): Set<string> {
  const tracked = new Set<string>();
  for (const row of candidates) {
    const address = String(row.address ?? "").toLowerCase();
    if (/^0x[0-9a-f]{40}$/.test(address)) tracked.add(address);
  }
  const eliteRows = [
    ...(elite?.wallets ?? []),
    ...Object.values(elite?.byWindow ?? {}).flat(),
  ];
  for (const row of eliteRows) {
    const address = String(row.address ?? "").toLowerCase();
    if (/^0x[0-9a-f]{40}$/.test(address)) tracked.add(address);
  }
  return tracked;
}

export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  let payload: {
    id?: string;
    webhookId?: string;
    type?: string;
    event?: { network?: string; activity?: Array<{ fromAddress?: string; toAddress?: string; hash?: string }> };
  };
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "invalid json" }, { status: 400 });
  }

  const signingKeys = alchemyWebhookSigningKeys(
    process.env as Record<string, string | undefined>,
    payload.event?.network,
    payload.webhookId ?? payload.id,
  );
  if (!signingKeys.length) {
    return NextResponse.json({ error: "Alchemy webhook signing key is not configured" }, { status: 503 });
  }

  const signature = request.headers.get("x-alchemy-signature");
  if (!verifyAlchemySignatureAny(rawBody, signature, signingKeys)) {
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  const { kv, waitUntil } = await getDataContext();
  const ids = webhookEventIds(payload);
  let duplicate = false;
  if (kv) {
    for (const id of ids) {
      const seen = await kv.get(`${DEDUPE_PREFIX}${id}`, "json");
      if (seen) {
        duplicate = true;
        break;
      }
    }
    if (!duplicate) {
      for (const id of ids) {
        await kv.put(`${DEDUPE_PREFIX}${id}`, JSON.stringify({ at: Date.now() }), { expirationTtl: DEDUPE_TTL });
      }
    }
  }

  let refreshed = 0;
  const chain = alchemyWebhookChain(payload.event?.network);
  if (!duplicate && kv) {
    const activity = payload.event?.activity ?? [];
    const seen = new Set<string>();
    for (const row of activity) {
      if (row.fromAddress) seen.add(row.fromAddress.toLowerCase());
      if (row.toAddress) seen.add(row.toAddress.toLowerCase());
    }
    if (seen.size) {
      const existing = ((await kv.get(LEADERBOARD_KV_KEYS.candidates, "json")) as CandidateRow[] | null) ?? [];
      const elite = ((await kv.get(LEADERBOARD_KV_KEYS.elite, "json")) as EliteStore | null) ?? null;
      const tracked = trackedAddresses(existing, elite);
      const now = Math.floor(Date.now() / 1000);
      const byAddr = new Map(existing.map((row) => [String(row.address ?? "").toLowerCase(), row]));
      for (const address of seen) {
        if (!tracked.has(address)) continue;
        const prev = byAddr.get(address) ?? { address, chains: [], lastSeen: 0, source: "alchemy-webhook" };
        prev.lastSeen = now;
        if (chain) prev.chains = [...new Set([...(prev.chains ?? []), chain])];
        byAddr.set(address, prev);
        refreshed += 1;
      }
      if (refreshed) {
        await kv.put(LEADERBOARD_KV_KEYS.candidates, JSON.stringify([...byAddr.values()]));
      }
      if (chain && elite) {
        let eliteChanged = false;
        const touch = (row: EliteWalletRow) => {
          const address = String(row.address ?? "").toLowerCase();
          if (!seen.has(address) || !tracked.has(address)) return;
          const chains = new Set(row.chainsActive ?? []);
          if (!chains.has(chain)) {
            chains.add(chain);
            row.chainsActive = [...chains];
            eliteChanged = true;
          }
        };
        for (const row of elite.wallets ?? []) touch(row);
        for (const rows of Object.values(elite.byWindow ?? {})) {
          for (const row of rows) touch(row);
        }
        if (eliteChanged) await kv.put(LEADERBOARD_KV_KEYS.elite, JSON.stringify(elite));
      }
    }
  }

  // Enqueue alpha trades for active mirrors. Runs even for event-level duplicates so a
  // delivery that was deduped before this feature existed still gets queued once; the
  // tx-hash check against mirror-queue.json and mirror-executions.json prevents doubles.
  let queued = 0;
  let queueSkippedDuplicate = 0;
  if (kv && chain) {
    const activity = payload.event?.activity ?? [];
    const mirrors = ((await kv.get("mirrors.json", "json")) as MirrorRow[] | null) ?? [];
    const hasCandidate = mirrors.some(
      (m) =>
        m?.status === "active" &&
        activity.some((row) => String(row.fromAddress ?? "").toLowerCase() === String(m.alphaWallet ?? "").toLowerCase()),
    );
    if (hasCandidate) {
      const queue = ((await kv.get("mirror-queue.json", "json")) as QueueRow[] | null) ?? [];
      const executions = ((await kv.get("mirror-executions.json", "json")) as QueueRow[] | null) ?? [];
      const entries = buildWebhookQueueEntries({ activity, chain, mirrors, queue, executions }) as QueueRow[];
      const outgoing = new Set(
        activity
          .filter((row) => row.hash && mirrors.some(
            (m) => m?.status === "active" && String(m.alphaWallet ?? "").toLowerCase() === String(row.fromAddress ?? "").toLowerCase(),
          ))
          .map((row) => String(row.hash).toLowerCase()),
      );
      queueSkippedDuplicate = Math.max(0, outgoing.size - entries.length);
      if (entries.length) {
        await kv.put("mirror-queue.json", JSON.stringify([...queue, ...entries].slice(-QUEUE_LIMIT)));
        queued = entries.length;
      }
    }
  }

  // Process newly queued signals now via the keeper service binding instead of waiting
  // for the 2-minute cron. Runs after the response (waitUntil); failures are ignored
  // because the cron sweep remains the fallback. Duplicates/ignored events never trigger.
  if (queued > 0) {
    await scheduleKeeperTrigger(queued, { waitUntil });
  }

  return NextResponse.json({
    ok: true,
    queued,
    queueSkippedDuplicate,
    duplicate,
    ingested: duplicate ? 0 : (payload.event?.activity?.length ?? 0),
    refreshed,
    chain,
    notifyConfigured: Boolean(process.env.ALCHEMY_NOTIFY_AUTH_TOKEN?.trim()),
  });
}

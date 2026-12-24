import { createHmac, timingSafeEqual } from "node:crypto";
import { LEADERBOARD_KV_KEYS } from "@/lib/indexer/constants";
import { buildWebhookQueueEntries } from "@/lib/mirror-queue-dedupe.mjs";
import type { KvBinding } from "@/lib/data-adapter";

export const EVM_WATCHER_CHAINS = [
  "ethereum",
  "base",
  "arbitrum",
  "optimism",
  "polygon",
  "unichain",
  "linea",
  "bsc",
  "avalanche",
  "scroll",
] as const;

export type EvmWatcherChain = (typeof EVM_WATCHER_CHAINS)[number];

const EVM_WATCHER_CHAIN_SET = new Set<string>(EVM_WATCHER_CHAINS);
const EVM_ADDR_RE = /^0x[0-9a-f]{40}$/;
const DEFAULT_MAX_SKEW_SECS = 300;
const QUEUE_LIMIT = 100;
const DEDUPE_PREFIX = "evm-watcher-webhook:";
const DEDUPE_TTL = 7 * 24 * 3600;

export const WATCHER_TIMESTAMP_HEADER = "x-evm-watcher-timestamp";
export const WATCHER_SIGNATURE_HEADER = "x-evm-watcher-signature";

export function isEvmWatcherChain(chain: unknown): chain is EvmWatcherChain {
  return typeof chain === "string" && EVM_WATCHER_CHAIN_SET.has(chain.trim().toLowerCase());
}

export function normalizeEvmWatcherChain(chain: unknown): EvmWatcherChain | null {
  if (typeof chain !== "string") return null;
  const lower = chain.trim().toLowerCase();
  return EVM_WATCHER_CHAIN_SET.has(lower) ? (lower as EvmWatcherChain) : null;
}

export function getEvmWatcherSecret(env: Record<string, string | undefined> = process.env): string | null {
  const secret = env.EVM_WATCHER_SECRET?.trim();
  return secret ? secret : null;
}

export function constantTimeEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function signEvmWatcherPayload(secret: string, timestampSec: string | number, rawBody: string): string {
  return createHmac("sha256", secret)
    .update(`${String(timestampSec)}.${rawBody}`, "utf8")
    .digest("hex");
}

export function verifyEvmWatcherHmac(input: {
  secret: string;
  timestampHeader: string | null;
  signatureHeader: string | null;
  rawBody: string;
  nowSec?: number;
  maxSkewSec?: number;
}): { ok: boolean; reason?: string } {
  const { secret, timestampHeader, signatureHeader, rawBody } = input;
  if (!secret) return { ok: false, reason: "secret_unconfigured" };
  if (!timestampHeader || !signatureHeader) return { ok: false, reason: "missing_headers" };

  const trimmedTs = timestampHeader.trim();
  if (!/^\d{1,12}$/.test(trimmedTs)) return { ok: false, reason: "invalid_timestamp" };
  const ts = Number.parseInt(trimmedTs, 10);
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000);
  const maxSkewSec = input.maxSkewSec ?? DEFAULT_MAX_SKEW_SECS;
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > maxSkewSec) {
    return { ok: false, reason: "timestamp_out_of_window" };
  }

  const normalizedSig = signatureHeader.trim().toLowerCase().replace(/^sha256=/, "");
  if (!/^[0-9a-f]{64}$/.test(normalizedSig)) return { ok: false, reason: "invalid_signature_format" };

  const expected = signEvmWatcherPayload(secret, trimmedTs, rawBody);
  if (!constantTimeEqual(expected, normalizedSig)) {
    return { ok: false, reason: "signature_mismatch" };
  }
  return { ok: true };
}

export function verifyWatchlistRequestAuth(input: {
  secret: string;
  authorizationHeader: string | null;
  timestampHeader: string | null;
  signatureHeader: string | null;
  nowSec?: number;
  maxSkewSec?: number;
}): { ok: boolean; method?: "bearer" | "hmac"; reason?: string } {
  const { secret, authorizationHeader, timestampHeader, signatureHeader } = input;
  if (!secret) return { ok: false, reason: "secret_unconfigured" };

  if (authorizationHeader) {
    const match = authorizationHeader.trim().match(/^Bearer\s+(.+)$/i);
    if (match && constantTimeEqual(secret, match[1].trim())) {
      return { ok: true, method: "bearer" };
    }
  }

  if (timestampHeader && signatureHeader) {
    const hmac = verifyEvmWatcherHmac({
      secret,
      timestampHeader,
      signatureHeader,
      rawBody: "",
      nowSec: input.nowSec,
      maxSkewSec: input.maxSkewSec,
    });
    if (hmac.ok) return { ok: true, method: "hmac" };
    return { ok: false, reason: hmac.reason };
  }

  return { ok: false, reason: "unauthorized" };
}

export type WatcherMirrorRow = {
  alphaWallet?: string;
  status?: string;
  allowedChains?: string[];
};

export type WatcherWatchlistResponse = {
  chains: Record<string, string[]>;
  totalWallets: number;
  activeMirrors: number;
  updatedAt: string;
};

export function buildWatcherWatchlist(
  mirrors: WatcherMirrorRow[],
  now: Date = new Date(),
): WatcherWatchlistResponse {
  const byChain = new Map<string, Set<string>>();
  const uniqueWallets = new Set<string>();
  let activeMirrors = 0;

  for (const row of mirrors ?? []) {
    if (!row || row.status !== "active") continue;
    const addr = String(row.alphaWallet ?? "").trim().toLowerCase();
    if (!EVM_ADDR_RE.test(addr)) continue;
    activeMirrors += 1;
    uniqueWallets.add(addr);

    const allowed = Array.isArray(row.allowedChains) && row.allowedChains.length
      ? row.allowedChains
      : ["base"];
    for (const rawChain of allowed) {
      const chain = normalizeEvmWatcherChain(rawChain);
      if (!chain) continue;
      let set = byChain.get(chain);
      if (!set) {
        set = new Set<string>();
        byChain.set(chain, set);
      }
      set.add(addr);
    }
  }

  const chains: Record<string, string[]> = {};
  for (const chain of EVM_WATCHER_CHAINS) {
    const set = byChain.get(chain);
    if (set && set.size > 0) {
      chains[chain] = [...set].sort();
    }
  }

  return {
    chains,
    totalWallets: uniqueWallets.size,
    activeMirrors,
    updatedAt: now.toISOString(),
  };
}

export type EvmWatcherEventInput = {
  txHash?: string;
  fromAddress?: string;
  toAddress?: string;
  tokenAddress?: string;
  tokenSymbol?: string;
  category?: string;
  logIndex?: number | string;
  blockNumber?: number;
};

export type EvmWatcherWebhookPayload = {
  id?: string;
  chain?: string;
  blockNumber?: number;
  events?: EvmWatcherEventInput[];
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
    if (EVM_ADDR_RE.test(address)) tracked.add(address);
  }
  const eliteRows = [
    ...(elite?.wallets ?? []),
    ...Object.values(elite?.byWindow ?? {}).flat(),
  ];
  for (const row of eliteRows) {
    const address = String(row.address ?? "").toLowerCase();
    if (EVM_ADDR_RE.test(address)) tracked.add(address);
  }
  return tracked;
}

export function watcherEventIds(payload: EvmWatcherWebhookPayload, chain: EvmWatcherChain): string[] {
  const ids = new Set<string>();
  if (payload.id && typeof payload.id === "string" && payload.id.trim()) {
    ids.add(`event:${payload.id.trim()}`);
  }
  for (const ev of payload.events ?? []) {
    if (ev?.txHash) {
      ids.add(`tx:${chain}:${String(ev.txHash).toLowerCase()}:${ev.logIndex ?? 0}`);
    }
  }
  return [...ids];
}

export async function processEvmWatcherWebhook(input: {
  payload: EvmWatcherWebhookPayload;
  chain: EvmWatcherChain;
  kv?: KvBinding;
  now?: Date;
}) {
  const { payload, chain, kv } = input;
  const now = input.now ?? new Date();
  const events = Array.isArray(payload.events) ? payload.events : [];

  const ids = watcherEventIds(payload, chain);
  let duplicate = false;
  if (kv && ids.length) {
    for (const id of ids) {
      const seen = await kv.get(`${DEDUPE_PREFIX}${id}`, "json");
      if (seen) {
        duplicate = true;
        break;
      }
    }
    if (!duplicate) {
      for (const id of ids) {
        await kv.put(`${DEDUPE_PREFIX}${id}`, JSON.stringify({ at: now.getTime() }), {
          expirationTtl: DEDUPE_TTL,
        });
      }
    }
  }

  let refreshed = 0;
  if (!duplicate && kv && events.length) {
    const seen = new Set<string>();
    for (const row of events) {
      if (row?.fromAddress) seen.add(String(row.fromAddress).toLowerCase());
      if (row?.toAddress) seen.add(String(row.toAddress).toLowerCase());
    }
    if (seen.size) {
      const existing = ((await kv.get(LEADERBOARD_KV_KEYS.candidates, "json")) as CandidateRow[] | null) ?? [];
      const elite = ((await kv.get(LEADERBOARD_KV_KEYS.elite, "json")) as EliteStore | null) ?? null;
      const tracked = trackedAddresses(existing, elite);
      const nowSec = Math.floor(now.getTime() / 1000);
      const byAddr = new Map(existing.map((row) => [String(row.address ?? "").toLowerCase(), row]));
      for (const address of seen) {
        if (!tracked.has(address)) continue;
        const prev = byAddr.get(address) ?? { address, chains: [], lastSeen: 0, source: "rust-ws-watcher" };
        prev.lastSeen = nowSec;
        prev.chains = [...new Set([...(prev.chains ?? []), chain])];
        byAddr.set(address, prev);
        refreshed += 1;
      }
      if (refreshed) {
        await kv.put(LEADERBOARD_KV_KEYS.candidates, JSON.stringify([...byAddr.values()]));
      }
      if (elite) {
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

  let queued = 0;
  let queueSkippedDuplicate = 0;
  if (kv && events.length) {
    const activity = events.map((ev) => ({
      fromAddress: ev.fromAddress,
      toAddress: ev.toAddress,
      hash: ev.txHash,
      category: ev.tokenAddress ? "token" : (ev.category ?? "token"),
      asset: ev.tokenSymbol,
      rawContract: ev.tokenAddress ? { address: ev.tokenAddress } : undefined,
    }));

    const mirrors = ((await kv.get("mirrors.json", "json")) as WatcherMirrorRow[] | null) ?? [];
    const hasCandidate = mirrors.some(
      (m) =>
        m?.status === "active" &&
        activity.some(
          (row) => String(row.fromAddress ?? "").toLowerCase() === String(m.alphaWallet ?? "").toLowerCase(),
        ),
    );
    if (hasCandidate) {
      const queue = ((await kv.get("mirror-queue.json", "json")) as QueueRow[] | null) ?? [];
      const executions = ((await kv.get("mirror-executions.json", "json")) as QueueRow[] | null) ?? [];
      const entries = buildWebhookQueueEntries({
        activity,
        chain,
        mirrors,
        queue,
        executions,
        now,
        source: "rust-ws-watcher",
      }) as QueueRow[];
      const outgoing = new Set(
        activity
          .filter(
            (row) =>
              row.hash &&
              mirrors.some(
                (m) =>
                  m?.status === "active" &&
                  String(m.alphaWallet ?? "").toLowerCase() === String(row.fromAddress ?? "").toLowerCase() &&
                  (m.allowedChains ?? ["base"]).includes(chain),
              ),
          )
          .map((row) => String(row.hash).toLowerCase()),
      );
      queueSkippedDuplicate = Math.max(0, outgoing.size - entries.length);
      if (entries.length) {
        await kv.put("mirror-queue.json", JSON.stringify([...queue, ...entries].slice(-QUEUE_LIMIT)));
        queued = entries.length;
      }
    }
  }

  return {
    ok: true,
    queued,
    queueSkippedDuplicate,
    duplicate,
    ingested: duplicate ? 0 : events.length,
    refreshed,
    chain,
    source: "rust-ws-watcher",
  };
}

import {
  activeMaintenance,
  shouldShowBanner,
} from "./maintenance";
import {
  getMaintenanceWindows,
  getOpsState,
} from "./storage";
import { getLeaderboardMeta } from "@/lib/indexer/storage";
import { evmScoredAt } from "@/lib/indexer/shared/failover-state.mjs";
import { getDataContext } from "@/lib/data-adapter";
import type { PublicStatus } from "./types";

export interface SubsystemHealth {
  indexerFresh: boolean;
  indexerScoredAt: string | null;
  evmEnrichmentErrorRate: number | null;
  degradedReasons: string[];
}

export interface HonestPublicStatus extends PublicStatus {
  effectiveHealth: "healthy" | "degraded" | "down";
  subsystems: SubsystemHealth;
}

/** Indexer cron is every 6 hours; treat scores older than 8 hours as stale. */
const INDEXER_STALE_MS = 8 * 60 * 60 * 1000;

export async function getPublicStatus(): Promise<PublicStatus> {
  const [windows, state] = await Promise.all([
    getMaintenanceWindows(),
    getOpsState(),
  ]);

  const maintenance = activeMaintenance(windows);
  const banner = shouldShowBanner(maintenance);
  const health = state.health?.overall ?? "healthy";
  const degraded = health === "degraded";
  const down = health === "down";

  let headline = "All systems operational";
  let operational = true;
  let expectedBackAt: string | null = null;

  if (maintenance && banner) {
    if (maintenance.status === "in_progress") {
      headline = maintenance.title;
      operational = false;
      expectedBackAt = maintenance.expectedEndAt;
    } else if (maintenance.status === "scheduled") {
      headline = `Scheduled maintenance: ${maintenance.title}`;
      operational = true;
      expectedBackAt = maintenance.expectedEndAt;
    }
  } else if (down) {
    headline = "Service disruption — investigating";
    operational = false;
  } else if (degraded) {
    headline = "Partial degradation — monitoring";
    operational = true;
  }

  return {
    operational,
    headline,
    maintenance: banner ? maintenance : null,
    lastCheckedAt: state.lastRunAt,
    expectedBackAt,
  };
}

export async function getDetailedPublicStatus(): Promise<HonestPublicStatus> {
  const [baseStatus, state, meta, dataCtx] = await Promise.all([
    getPublicStatus(),
    getOpsState(),
    getLeaderboardMeta().catch(() => null),
    getDataContext().catch(() => ({ kv: null })),
  ]);

  const degradedReasons: string[] = [];

  // Freshness keeps the conservative EVM timestamp (a later non-EVM merge must not
  // make stale EVM scores look fresh). The displayed timestamp matches the
  // scoredAt that /api/leaderboard reports, so /status no longer lags behind it.
  const evmScored = evmScoredAt(meta);
  const scoredAt = meta?.scoredAt ?? evmScored;
  let indexerFresh = true;
  if (!evmScored) {
    indexerFresh = false;
    degradedReasons.push("Leaderboard indexer has no recorded EVM score timestamp");
  } else {
    const ageMs = Date.now() - Date.parse(evmScored);
    if (Number.isFinite(ageMs) && ageMs > INDEXER_STALE_MS) {
      indexerFresh = false;
      degradedReasons.push(`EVM leaderboard scores are stale (${Math.round(ageMs / 3_600_000)}h old)`);
    }
  }

  let evmEnrichmentErrorRate: number | null = null;
  try {
    if (dataCtx.kv) {
      const cached = (await dataCtx.kv.get("leaderboard-cache:90d", "json")) as {
        data?: { wallets?: Array<{ chainsActive?: string[]; enrichment?: { swapErrors?: string[] } }> };
      } | null;
      const wallets = cached?.data?.wallets ?? [];
      const evmWallets = wallets.filter(
        (w) => Array.isArray(w.chainsActive) && w.chainsActive.some((c) => c !== "xrpl" && c !== "solana" && c !== "tron" && c !== "stellar"),
      );
      if (evmWallets.length > 0) {
        const errored = evmWallets.filter((w) => (w.enrichment?.swapErrors?.length ?? 0) > 0).length;
        evmEnrichmentErrorRate = Math.round((errored / evmWallets.length) * 100) / 100;
        if (evmEnrichmentErrorRate >= 0.2) {
          degradedReasons.push(
            `EVM swap-scan RPC errors affecting ${errored}/${evmWallets.length} wallets (${Math.round(evmEnrichmentErrorRate * 100)}%)`,
          );
        }
      }
    }
  } catch {
    // Non-fatal
  }

  const opsHealth = state.health?.overall ?? "healthy";
  if (opsHealth === "degraded") degradedReasons.push("Ops health check reported degraded status");
  else if (opsHealth === "down") degradedReasons.push("Ops health check reported service down");

  const down = opsHealth === "down";
  const degraded = !down && (opsHealth === "degraded" || degradedReasons.length > 0);
  const effectiveHealth: "healthy" | "degraded" | "down" = down
    ? "down"
    : degraded
      ? "degraded"
      : "healthy";

  let headline = baseStatus.headline;
  if (!baseStatus.maintenance && down) {
    headline = "Service disruption — investigating";
  } else if (!baseStatus.maintenance && degraded) {
    headline = "Partial degradation — monitoring";
  }

  return {
    ...baseStatus,
    headline,
    operational: down ? false : baseStatus.operational,
    effectiveHealth,
    subsystems: {
      indexerFresh,
      indexerScoredAt: scoredAt,
      evmEnrichmentErrorRate,
      degradedReasons,
    },
  };
}

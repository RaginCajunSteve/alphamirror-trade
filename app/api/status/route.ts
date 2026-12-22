import { NextResponse } from "next/server";
import { getDetailedPublicStatus } from "@/lib/ops/status";
import { getMaintenanceWindows, getOpsState } from "@/lib/ops/storage";

export const dynamic = "force-dynamic";

export async function GET() {
  const [status, windows, state] = await Promise.all([
    getDetailedPublicStatus(),
    getMaintenanceWindows(),
    getOpsState(),
  ]);

  return NextResponse.json({
    ...status,
    upcoming: windows.filter((w) => w.status === "scheduled").slice(0, 3),
    health: status.effectiveHealth,
    opsHealth: state.health?.overall ?? null,
    roiScore: state.roi?.roiScore ?? null,
    securityScore: state.security?.score ?? null,
    opsPhase: state.phase,
    opsCycle: state.cycle,
  });
}

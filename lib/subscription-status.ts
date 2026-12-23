import type { Subscription, MirrorConfig, PlanId } from "./types";

export function effectivePlan(row: Subscription): PlanId {
  if (row.plan !== "pro") return "free";
  return row.stripeSubscriptionId || !row.expiresAt || Date.parse(row.expiresAt) > Date.now()
    ? "pro" : "free";
}

function walletKey(address: string) {
  return /^0x[0-9a-f]{40}$/i.test(address) ? address.toLowerCase() : address;
}

export async function eligibleMirrors(mirrors: MirrorConfig[], load: () => Promise<Subscription[]>) {
  const active = mirrors.filter(m => m.status === "active");
  if (!active.some(m => m.mode === "live")) return active;
  const owners = new Set((await load()).filter(s => effectivePlan(s) === "pro")
    .map(s => walletKey(s.userAddress)));
  return active.filter(m => m.mode !== "live" || owners.has(walletKey(m.userAddress)));
}

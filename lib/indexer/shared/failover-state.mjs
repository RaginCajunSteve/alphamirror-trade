export const KV_FAILOVER_STATE = "indexer-runner-state";

export function defaultRunnerState(now = new Date()) {
  const updatedAt = now.toISOString();
  return {
    activeRunner: "cloudflare",
    reason: "init",
    trippedAt: null,
    switchBackAt: null,
    lastCloudflareSuccessAt: null,
    lastPi17SuccessAt: null,
    dailyCalls: { date: updatedAt.slice(0, 10), count: 0 },
    updatedAt,
  };
}

export function normalizeRunnerState(raw, now = new Date()) {
  const defaults = defaultRunnerState(now);
  const { date } = defaults.dailyCalls;
  const count = raw?.dailyCalls?.date === date ? raw.dailyCalls.count : 0;
  return {
    ...defaults,
    ...raw,
    dailyCalls: { date, count: Number.isSafeInteger(count) && count >= 0 ? count : 0 },
  };
}

export function isPaywallError(errOrMsg, status = errOrMsg?.status) {
  return status === 402 || status === 429 ||
    /402|429|payment required|rate.?limit|too many requests|quota|compute unit|cu limit|monthly limit|daily limit|free tier|paywall|subrequest|cpu time|exceeded|credit/i.test(errOrMsg?.message ?? errOrMsg);
}

export function computeSwitchBackAt(now = new Date(), reason = "") {
  const next = new Date(now);
  if (/429|rate.?limit|too many requests/i.test(reason) &&
      !/402|daily|quota|cap|subrequest|budget|monthly|paywall/i.test(reason)) {
    next.setUTCHours(next.getUTCHours() + 6);
  } else {
    next.setUTCHours(24, 5, 0, 0);
  }
  return next.toISOString();
}

/** EVM score time. XRPL/TRON merges refresh scoredAt and must not count as an EVM rescore. */
export function evmScoredAt(meta) {
  if (meta?.evmScoredAt) return meta.evmScoredAt;
  const scored = meta?.scoredAt ? Date.parse(meta.scoredAt) : NaN;
  const started = meta?.startedAt ? Date.parse(meta.startedAt) : NaN;
  // A later scoredAt with an older startedAt means a non-EVM merge refreshed the timestamp.
  if (Number.isFinite(scored) && Number.isFinite(started) && scored - started > 2 * 3600 * 1000) {
    return meta.startedAt;
  }
  return meta?.scoredAt ?? null;
}

export function shouldCloudflareSkip(state, now = new Date(), scoredAt = null, staleHours = 8) {
  if (state.activeRunner !== "pi17") {
    return { skip: false, probe: false, reason: "cloudflare-active" };
  }
  const scoredMs = scoredAt ? Date.parse(scoredAt) : NaN;
  if (Number.isFinite(scoredMs) && now.getTime() - scoredMs > staleHours * 3600 * 1000) {
    return { skip: false, probe: true, reason: "scores-stale" };
  }
  if (state.switchBackAt && now.getTime() < Date.parse(state.switchBackAt)) {
    return { skip: true, probe: false, reason: "pi17-active-cooldown" };
  }
  return { skip: false, probe: true, reason: "switchback-probe" };
}

export function tripToPi17(state, reason, now = new Date()) {
  const updatedAt = now.toISOString();
  return {
    ...normalizeRunnerState(state, now),
    activeRunner: "pi17", reason, trippedAt: updatedAt,
    switchBackAt: computeSwitchBackAt(now, reason), updatedAt,
  };
}

export function recordCloudflareSuccess(state, callsAdded = 0, now = new Date()) {
  const next = normalizeRunnerState(state, now);
  next.dailyCalls.count += callsAdded;
  const updatedAt = now.toISOString();
  return {
    ...next,
    activeRunner: "cloudflare", reason: "ok", trippedAt: null, switchBackAt: null,
    lastCloudflareSuccessAt: updatedAt, updatedAt,
  };
}

export function recordPi17Success(state, now = new Date()) {
  const updatedAt = now.toISOString();
  return { ...normalizeRunnerState(state, now), lastPi17SuccessAt: updatedAt, updatedAt };
}

/** Same 8h EVM stale window `/api/status` uses. Indexer cron is every 6 hours. */
export const PI17_EVM_STALE_HOURS = 8;

export function shouldPi17TakeOver(state, metaScoredAt, now = new Date(), staleHours = PI17_EVM_STALE_HOURS) {
  if (state.activeRunner === "pi17") {
    return { shouldRun: true, reason: state.reason || "failover-active" };
  }
  // EVM score age is authoritative. XRPL/TRON merges refresh scoredAt, and a
  // later lastCloudflareSuccessAt must not hide a stalled EVM desk indexer.
  const scoredMs = metaScoredAt ? Date.parse(metaScoredAt) : NaN;
  if (Number.isFinite(scoredMs) && now.getTime() - scoredMs > staleHours * 3600 * 1000) {
    return { shouldRun: true, reason: "cloudflare-stale" };
  }
  const latestCf = state.lastCloudflareSuccessAt || metaScoredAt || null;
  if (!latestCf) return { shouldRun: true, reason: "cloudflare-no-recent-success" };
  if (now.getTime() - Date.parse(latestCf) > staleHours * 3600 * 1000) {
    return { shouldRun: true, reason: "cloudflare-stale" };
  }
  return { shouldRun: false, reason: "cloudflare-healthy" };
}

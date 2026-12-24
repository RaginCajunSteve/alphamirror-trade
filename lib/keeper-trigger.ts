/**
 * Ask alpha-wallet-keeper to process mirror-queue.json right after the Alchemy
 * webhook queues new signals, instead of waiting for the 2-minute cron (0-120 s).
 *
 * The call goes over the KEEPER_WORKER service binding (wrangler.jsonc) and carries
 * the shared KEEPER_TRIGGER_SECRET. It is best effort: any failure is logged and the
 * 2-minute cron remains the fallback. Nothing here changes queue contents or dedupe.
 */

export const KEEPER_TRIGGER_URL = "https://alpha-wallet-keeper/internal/keeper/process-queue";
export const KEEPER_TRIGGER_HEADER = "x-keeper-trigger-secret";
export const KEEPER_TRIGGER_TIMEOUT_MS = 25_000;

export type KeeperBinding = {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
};

export type KeeperTriggerEnv = {
  KEEPER_WORKER?: KeeperBinding;
  KEEPER_TRIGGER_SECRET?: string;
};

export type KeeperTriggerResult =
  | { triggered: true; status: number; ran: boolean | null }
  | { triggered: false; reason: "no-binding" | "no-secret" | "rejected" | "error"; status?: number };

export type WaitUntil = (task: Promise<unknown>) => void;

async function cloudflareEnv(): Promise<KeeperTriggerEnv | null> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { env } = await getCloudflareContext({ async: true });
    return (env as KeeperTriggerEnv) ?? null;
  } catch {
    return null;
  }
}

/** Call the keeper once. Never throws. */
export async function triggerKeeper(
  env: KeeperTriggerEnv | null,
  { timeoutMs = KEEPER_TRIGGER_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<KeeperTriggerResult> {
  const binding = env?.KEEPER_WORKER;
  if (!binding || typeof binding.fetch !== "function") return { triggered: false, reason: "no-binding" };
  const secret = typeof env?.KEEPER_TRIGGER_SECRET === "string" ? env.KEEPER_TRIGGER_SECRET.trim() : "";
  if (!secret) return { triggered: false, reason: "no-secret" };

  try {
    const response = await binding.fetch(
      new Request(KEEPER_TRIGGER_URL, {
        method: "POST",
        headers: { [KEEPER_TRIGGER_HEADER]: secret, "content-type": "application/json" },
        body: JSON.stringify({ source: "alchemy-webhook" }),
        signal: AbortSignal.timeout(timeoutMs),
      }),
    );
    if (!response.ok) {
      console.warn(`keeper trigger rejected: status=${response.status}`);
      return { triggered: false, reason: "rejected", status: response.status };
    }
    let ran: boolean | null = null;
    try {
      const body = (await response.json()) as { ran?: unknown };
      ran = typeof body?.ran === "boolean" ? body.ran : null;
    } catch {
      ran = null;
    }
    return { triggered: true, status: response.status, ran };
  } catch (err) {
    console.warn("keeper trigger failed: " + (err instanceof Error ? err.message : String(err)));
    return { triggered: false, reason: "error" };
  }
}

/**
 * Schedule a keeper trigger without blocking the webhook response.
 * Only runs when queuedCount > 0. Uses ctx.waitUntil on Workers; elsewhere the
 * promise runs detached. Never throws and never rejects.
 */
export async function scheduleKeeperTrigger(
  queuedCount: number,
  deps: {
    waitUntil?: WaitUntil;
    loadEnv?: () => Promise<KeeperTriggerEnv | null>;
    trigger?: (env: KeeperTriggerEnv | null) => Promise<KeeperTriggerResult>;
  } = {},
): Promise<boolean> {
  if (!(Number(queuedCount) > 0)) return false;
  const loadEnv = deps.loadEnv ?? cloudflareEnv;
  const trigger = deps.trigger ?? ((env: KeeperTriggerEnv | null) => triggerKeeper(env));

  const task = (async () => {
    try {
      await trigger(await loadEnv());
    } catch (err) {
      console.warn("keeper trigger scheduling failed: " + (err instanceof Error ? err.message : String(err)));
    }
  })();

  try {
    if (typeof deps.waitUntil === "function") deps.waitUntil(task);
    else void task;
  } catch {
    void task;
  }
  return true;
}

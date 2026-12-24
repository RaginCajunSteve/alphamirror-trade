import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

// In-memory KV standing in for DATA_KV. Values are stored parsed, like KV "json" reads.
const rows = new Map();
const waited = [];
const keeperCalls = [];
let keeperImpl = async () => new Response(JSON.stringify({ ok: true, ran: true }), { status: 200 });

function makeKv() {
  return {
    get: async (name) => (rows.has(name) ? structuredClone(rows.get(name)) : null),
    put: async (name, data) => {
      rows.set(name, JSON.parse(data));
    },
    delete: async (name) => {
      rows.delete(name);
    },
  };
}

globalThis.testEnv = {
  DATA_KV: makeKv(),
  KEEPER_TRIGGER_SECRET: "trigger-secret-" + crypto.randomUUID(),
  KEEPER_WORKER: {
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      keeperCalls.push({
        url: request.url,
        method: request.method,
        secret: request.headers.get("x-keeper-trigger-secret"),
      });
      return keeperImpl(request);
    },
  },
};

registerHooks({
  resolve(name, context, next) {
    if (name === "next/server") return next("next/server.js", context);
    if (name === "@opennextjs/cloudflare") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export function getCloudflareContext(){return {env:globalThis.testEnv, ctx:{waitUntil(p){globalThis.testWaited.push(p)}}}}",
      };
    }
    if (name.startsWith("@/")) {
      const bare = name.slice(2);
      const ext = /\.[mt]js$/.test(bare) ? "" : ".ts";
      return next(new URL("../" + bare + ext, import.meta.url).href, context);
    }
    if (name.startsWith(".") && context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href)
        && !/\.[mt]js$|\.ts$/.test(name)) return next(name + ".ts", context);
    return next(name, context);
  },
});
globalThis.testWaited = waited;

const route = await import("../app/api/webhooks/alchemy-address-activity/route.ts");
const trigger = await import("../lib/keeper-trigger.ts");
const pipeline = await import("../workers/pipeline-cron.mjs");
const lock = await import("../workers/keeper-lock.mjs");

const SIGNING_KEY = "test-signing-key-" + crypto.randomUUID();
process.env.ALCHEMY_WEBHOOK_SIGNING_KEY = SIGNING_KEY;

const ALPHA = "0x" + "a1".repeat(20);
const OTHER = "0x" + "b2".repeat(20);
const USER = "0x" + "c3".repeat(20);
const H1 = "0x" + "11".repeat(32);
const H2 = "0x" + "22".repeat(32);
const H3 = "0x" + "33".repeat(32);

function sign(body, key = SIGNING_KEY) {
  return createHmac("sha256", key).update(body, "utf8").digest("hex");
}

async function post(payload, { signature } = {}) {
  const body = JSON.stringify(payload);
  const headers = { "content-type": "application/json" };
  const sig = signature === undefined ? sign(body) : signature;
  if (sig !== null) headers["x-alchemy-signature"] = sig;
  return route.POST(new Request("https://alphamirror.trade/api/webhooks/alchemy-address-activity", {
    method: "POST", headers, body,
  }));
}

function activityPayload(id, activity, network = "BASE_MAINNET") {
  return { id, webhookId: "wh_test", type: "ADDRESS_ACTIVITY", event: { network, activity } };
}

function seedMirrors() {
  rows.clear();
  waited.length = 0;
  keeperCalls.length = 0;
  keeperImpl = async () => new Response(JSON.stringify({ ok: true, ran: true }), { status: 200 });
  rows.set("mirrors.json", [
    { id: "m-paper", userAddress: USER, alphaWallet: ALPHA, status: "active", mode: "paper",
      perTradeCapUsd: 100, dailyCapUsd: 500, userRatioPct: 50, allowedChains: ["base", "optimism"] },
  ]);
  rows.set("mirror-queue.json", []);
  rows.set("mirror-executions.json", []);
}

async function settle() {
  await Promise.allSettled(waited.splice(0));
  // Detached fallbacks (no waitUntil) resolve on the microtask queue.
  await new Promise((resolve) => setTimeout(resolve, 10));
}

const kv = () => globalThis.testEnv.DATA_KV;
const FAST = { verifyDelayMs: 0 };

// ---------------------------------------------------------------- webhook side

test("webhook that queues a new signal schedules a keeper trigger through waitUntil", async () => {
  seedMirrors();
  const res = await post(activityPayload("evt-trigger", [
    { fromAddress: ALPHA, toAddress: OTHER, hash: H1, category: "external" },
  ]));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).queued, 1);
  assert.equal(waited.length, 1, "trigger must be handed to ctx.waitUntil");
  await settle();
  assert.equal(keeperCalls.length, 1);
  assert.equal(keeperCalls[0].method, "POST");
  assert.equal(new URL(keeperCalls[0].url).pathname, "/internal/keeper/process-queue");
  assert.equal(keeperCalls[0].secret, globalThis.testEnv.KEEPER_TRIGGER_SECRET);
});

test("webhook response does not wait for the keeper trigger to finish", async () => {
  seedMirrors();
  let release;
  keeperImpl = () => new Promise((resolve) => {
    release = () => resolve(new Response("{}", { status: 200 }));
  });
  const res = await Promise.race([
    post(activityPayload("evt-slow", [{ fromAddress: ALPHA, toAddress: OTHER, hash: H1, category: "external" }])),
    new Promise((_, reject) => setTimeout(() => reject(new Error("webhook blocked on keeper")), 1000)),
  ]);
  assert.equal(res.status, 200);
  assert.equal(waited.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(typeof release, "function", "keeper trigger was started in the background");
  release();
  await settle();
});

test("duplicate or ignored webhook deliveries do not trigger the keeper", async () => {
  seedMirrors();
  const first = activityPayload("evt-dup", [{ fromAddress: ALPHA, toAddress: OTHER, hash: H1, category: "external" }]);
  assert.equal((await (await post(first)).json()).queued, 1);
  await settle();
  assert.equal(keeperCalls.length, 1);

  const again = await (await post(first)).json();
  assert.equal(again.queued, 0);
  const resent = await (await post(activityPayload("evt-dup-2", [
    { fromAddress: ALPHA, toAddress: OTHER, hash: H1, category: "external" },
  ]))).json();
  assert.equal(resent.queued, 0);
  const ignored = await (await post(activityPayload("evt-ignored", [
    { fromAddress: OTHER, toAddress: ALPHA, hash: H2, category: "external" },
  ]))).json();
  assert.equal(ignored.queued, 0);
  const unsigned = await post(activityPayload("evt-unsigned", [
    { fromAddress: ALPHA, toAddress: OTHER, hash: H3, category: "external" },
  ]), { signature: null });
  assert.equal(unsigned.status, 401);
  await settle();
  assert.equal(keeperCalls.length, 1, "no trigger for queued === 0");
  assert.equal(waited.length, 0);
});

test("keeper trigger failure, rejection, or timeout never changes the webhook 200 response", async () => {
  for (const impl of [
    async () => { throw new Error("service binding unavailable"); },
    async () => new Response("unauthorized", { status: 401 }),
    async () => new Response("boom", { status: 500 }),
    async () => { throw new DOMException("The operation timed out", "TimeoutError"); },
  ]) {
    seedMirrors();
    keeperImpl = impl;
    const res = await post(activityPayload("evt-fail-" + crypto.randomUUID(), [
      { fromAddress: ALPHA, toAddress: OTHER, hash: H1, category: "external" },
    ]));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).queued, 1);
    await settle();
    assert.equal(keeperCalls.length, 1);
    // Signal stays queued for the cron fallback.
    assert.equal(rows.get("mirror-queue.json")[0].status, "queued");
  }
});

test("missing binding or missing secret skips the trigger without throwing", async () => {
  const env = globalThis.testEnv;
  keeperCalls.length = 0;
  assert.deepEqual(await trigger.triggerKeeper({ KEEPER_TRIGGER_SECRET: "x" }), { triggered: false, reason: "no-binding" });
  assert.deepEqual(await trigger.triggerKeeper({ KEEPER_WORKER: env.KEEPER_WORKER }), { triggered: false, reason: "no-secret" });
  assert.equal(await trigger.scheduleKeeperTrigger(0, { loadEnv: async () => env }), false);
  assert.equal(keeperCalls.length, 0);

  seedMirrors();
  const saved = env.KEEPER_WORKER;
  delete env.KEEPER_WORKER;
  try {
    const res = await post(activityPayload("evt-nobinding", [
      { fromAddress: ALPHA, toAddress: OTHER, hash: H1, category: "external" },
    ]));
    assert.equal(res.status, 200);
    await settle();
  } finally {
    env.KEEPER_WORKER = saved;
  }
});

test("scheduleKeeperTrigger runs detached when waitUntil is unavailable and swallows errors", async () => {
  let called = 0;
  const ok = await trigger.scheduleKeeperTrigger(2, {
    loadEnv: async () => ({}),
    trigger: async () => { called++; throw new Error("nope"); },
  });
  assert.equal(ok, true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(called, 1);

  const throwingWaitUntil = () => { throw new Error("waitUntil broken"); };
  assert.equal(await trigger.scheduleKeeperTrigger(1, {
    waitUntil: throwingWaitUntil,
    loadEnv: async () => { throw new Error("no context"); },
  }), true);
});

// ---------------------------------------------------------------- keeper HTTP trigger

function keeperRequest(path = "/internal/keeper/process-queue", { method = "POST", secret } = {}) {
  const headers = {};
  if (secret !== undefined) headers["x-keeper-trigger-secret"] = secret;
  return new Request("https://alpha-wallet-keeper" + path, { method, headers });
}

test("keeper HTTP trigger rejects unauthorized, misconfigured, and unknown requests", async () => {
  seedMirrors();
  rows.set("mirror-queue.json", [queuedEntry("mq-1", H1)]);
  const env = { DATA_KV: kv(), KEEPER_TRIGGER_SECRET: "correct-horse" };
  const worker = pipeline.default;

  assert.equal((await worker.fetch(keeperRequest(), env)).status, 401);
  assert.equal((await worker.fetch(keeperRequest(undefined, { secret: "wrong" }), env)).status, 401);
  assert.equal((await worker.fetch(keeperRequest(undefined, { secret: "correct-horse-x" }), env)).status, 401);
  assert.equal((await worker.fetch(keeperRequest(undefined, { method: "GET", secret: "correct-horse" }), env)).status, 405);
  assert.equal((await worker.fetch(keeperRequest("/__scheduled", { secret: "correct-horse" }), env)).status, 404);
  assert.equal((await worker.fetch(keeperRequest("/", { method: "GET" }), env)).status, 404);
  // Fails closed when the secret is not configured, even if a header is supplied.
  assert.equal((await worker.fetch(keeperRequest(undefined, { secret: "anything" }), { DATA_KV: kv() })).status, 503);
  assert.equal((await worker.fetch(keeperRequest(undefined, { secret: "" }), { DATA_KV: kv(), KEEPER_TRIGGER_SECRET: "  " })).status, 503);

  assert.equal(rows.get("mirror-queue.json")[0].status, "queued", "rejected requests must not process the queue");
  assert.deepEqual(rows.get("mirror-executions.json"), []);
  assert.equal(rows.has(lock.KEEPER_LOCK_KEY), false);
});

function queuedEntry(id, hash, extra = {}) {
  return { id, alphaWallet: ALPHA, chain: "base", newTransfers: 1, status: "queued",
    timestamp: new Date().toISOString(), alphaTxHash: hash, txHashes: [hash], source: "alchemy-webhook", ...extra };
}

test("authorized keeper trigger processes queued webhook signals once", async (t) => {
  seedMirrors();
  t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 500 }));
  rows.set("mirror-queue.json", [queuedEntry("mq-1", H1)]);
  const env = { DATA_KV: kv(), KEEPER_TRIGGER_SECRET: "correct-horse", ALCHEMY_API_KEY: "test" };
  const res = await pipeline.default.fetch(keeperRequest(undefined, { secret: "correct-horse" }), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ran, true);
  assert.equal(body.passes, 1);
  assert.equal(rows.get("mirror-executions.json").length, 1);
  assert.equal(rows.get("mirror-queue.json")[0].status, "simulated");
  assert.equal(rows.has(lock.KEEPER_LOCK_KEY), false, "lease released");

  // A second trigger finds nothing queued and records nothing new.
  const again = await pipeline.default.fetch(keeperRequest(undefined, { secret: "correct-horse" }), env);
  assert.equal(again.status, 200);
  assert.equal(rows.get("mirror-executions.json").length, 1);
});

// ---------------------------------------------------------------- lease / concurrency

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

test("concurrent keeper runs: the lease lets only one run process the queue", async () => {
  seedMirrors();
  rows.set("mirror-queue.json", [queuedEntry("mq-1", H1)]);
  const gate = deferred();
  let executions = 0;
  const slowTick = async (store) => {
    executions++;
    await gate.promise;
    return pipeline.keeperTick(store, { ALCHEMY_API_KEY: "test" });
  };

  const first = lock.runKeeperExclusive(kv(), {}, slowTick, { ...FAST, source: "webhook-trigger" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(rows.get(lock.KEEPER_LOCK_KEY)?.token, "first run holds the lease");

  const second = await lock.runKeeperExclusive(kv(), {}, slowTick, { ...FAST, source: "cron" });
  assert.equal(second.ran, false);
  assert.equal(second.reason, "locked");
  assert.equal(executions, 1);
  assert.ok(rows.get(lock.KEEPER_RERUN_KEY), "busy trigger records a rerun request");

  gate.resolve();
  const firstResult = await first;
  assert.equal(firstResult.ran, true);
  // The rerun request causes exactly one bounded follow-up pass, which finds nothing new.
  assert.equal(firstResult.passes, 2);
  assert.equal(rows.get("mirror-executions.json").length, 1);
  assert.equal(rows.has(lock.KEEPER_LOCK_KEY), false);
});

test("signal queued while a keeper run holds the lease is picked up by one follow-up pass", async (t) => {
  seedMirrors();
  // Pause the first keeperTick inside its paper price lookup, after it has read the queue.
  let priceCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    priceCalls++;
    if (priceCalls === 1) await gate.promise;
    return new Response("{}", { status: 500 });
  });
  rows.set("mirror-queue.json", [queuedEntry("mq-a", H1)]);
  const gate = deferred();
  const seen = [];
  const tick = async (store) => {
    seen.push(rows.get("mirror-queue.json").filter((e) => e.status === "queued").map((e) => e.id));
    return pipeline.keeperTick(store, { ALCHEMY_API_KEY: "test" });
  };

  const run = lock.runKeeperExclusive(kv(), {}, tick, { ...FAST, source: "webhook-trigger" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(priceCalls, 1, "first pass is mid-flight");
  // Signal B arrives mid-run; its trigger finds the lease held.
  rows.set("mirror-queue.json", [...rows.get("mirror-queue.json"), queuedEntry("mq-b", H2)]);
  const busy = await lock.runKeeperExclusive(kv(), {}, tick, { ...FAST, source: "webhook-trigger" });
  assert.equal(busy.ran, false);

  gate.resolve();
  const result = await run;
  assert.equal(result.passes, 2);
  assert.equal(result.followUp, true);
  assert.deepEqual(seen, [["mq-a"], ["mq-b"]]);
  assert.deepEqual(rows.get("mirror-queue.json").map((e) => e.status), ["simulated", "simulated"]);
  assert.equal(rows.has(lock.KEEPER_LOCK_KEY), false);
  assert.equal(rows.has(lock.KEEPER_RERUN_KEY), false);
});

test("follow-up is bounded to one extra pass and entries left queued do not loop", async () => {
  seedMirrors();
  // Entry that keeperTick never processes (e.g. no eligible mirror) stays queued.
  rows.set("mirror-queue.json", [queuedEntry("mq-stuck", H1)]);
  let calls = 0;
  const noopTick = async () => { calls++; return 0; };
  const result = await lock.runKeeperExclusive(kv(), {}, noopTick, { ...FAST });
  assert.equal(calls, 1);
  assert.equal(result.passes, 1);

  calls = 0;
  const appendingTick = async () => {
    calls++;
    rows.set("mirror-queue.json", [...rows.get("mirror-queue.json"), queuedEntry("mq-new-" + calls, "0x" + String(calls + 3).repeat(32))]);
    return 0;
  };
  const bounded = await lock.runKeeperExclusive(kv(), {}, appendingTick, { ...FAST });
  assert.equal(calls, 2, "at most one follow-up pass");
  assert.equal(bounded.passes, 2);
});

test("lease is released when keeperTick throws, and expired leases can be reclaimed", async () => {
  seedMirrors();
  await assert.rejects(lock.runKeeperExclusive(kv(), {}, async () => { throw new Error("rpc down"); }, FAST));
  assert.equal(rows.has(lock.KEEPER_LOCK_KEY), false);

  rows.set(lock.KEEPER_LOCK_KEY, { token: "dead-holder", expiresAt: Date.now() - 1 });
  let calls = 0;
  const result = await lock.runKeeperExclusive(kv(), {}, async () => { calls++; return 0; }, FAST);
  assert.equal(result.ran, true);
  assert.equal(calls, 1);

  rows.set(lock.KEEPER_LOCK_KEY, { token: "live-holder", expiresAt: Date.now() + 60_000 });
  assert.equal(await lock.acquireKeeperLock(kv(), FAST), null);
});

test("cron scheduled handler still runs watcher, keeper (under the lease) and paper marking", async (t) => {
  seedMirrors();
  t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 500 }));
  rows.set("mirror-queue.json", [queuedEntry("mq-cron", H3)]);
  const tasks = [];
  await pipeline.default.scheduled({}, { DATA_KV: kv(), ALCHEMY_API_KEY: "test" }, { waitUntil: (p) => tasks.push(p) });
  await Promise.all(tasks);
  assert.equal(rows.get("mirror-executions.json").length, 1);
  assert.equal(rows.get("mirror-queue.json")[0].status, "simulated");
  assert.equal(rows.has(lock.KEEPER_LOCK_KEY), false);
});

test("end to end: signed webhook queues, triggers the keeper, and the signal is executed as a paper fill", async (t) => {
  seedMirrors();
  t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 500 }));
  const env = { DATA_KV: kv(), KEEPER_TRIGGER_SECRET: globalThis.testEnv.KEEPER_TRIGGER_SECRET, ALCHEMY_API_KEY: "test" };
  keeperImpl = (request) => pipeline.default.fetch(request, env);

  const res = await post(activityPayload("evt-e2e-trigger", [
    { fromAddress: ALPHA, toAddress: OTHER, hash: H1, category: "external" },
  ]));
  assert.equal(res.status, 200);
  await settle();
  assert.equal(keeperCalls.length, 1);
  assert.equal(rows.get("mirror-executions.json").length, 1);
  assert.equal(rows.get("mirror-queue.json")[0].status, "simulated");

  // Cron afterwards must not execute it again.
  const tasks = [];
  await pipeline.default.scheduled({}, env, { waitUntil: (p) => tasks.push(p) });
  await Promise.all(tasks);
  assert.equal(rows.get("mirror-executions.json").length, 1);
});

test("keeper write-back keeps entries appended while the tick was running", async (t) => {
  seedMirrors();
  rows.set("mirror-queue.json", [queuedEntry("mq-a", H1)]);
  const gate = deferred();
  let priceCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    priceCalls++;
    if (priceCalls === 1) await gate.promise;
    return new Response("{}", { status: 500 });
  });
  const tick = pipeline.keeperTick(kv(), { ALCHEMY_API_KEY: "test" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(priceCalls, 1);
  rows.set("mirror-queue.json", [...rows.get("mirror-queue.json"), queuedEntry("mq-b", H2)]);
  gate.resolve();
  await tick;
  const queue = rows.get("mirror-queue.json");
  assert.deepEqual(queue.map((e) => [e.id, e.status]), [["mq-a", "simulated"], ["mq-b", "queued"]]);
  assert.equal(rows.get("mirror-executions.json").length, 1);
});

// ---------------------------------------------------------------- config

test("service binding and cron fallback are configured", () => {
  const main = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  assert.match(main, /"binding":\s*"KEEPER_WORKER",\s*"service":\s*"alpha-wallet-keeper"/);
  const keeper = readFileSync(new URL("../wrangler.keeper.jsonc", import.meta.url), "utf8");
  assert.match(keeper, /"crons":\s*\["\*\/2 \* \* \* \*"\]/);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

// Isolate storage from deployed KV bindings and resolve Next aliases.
const rows = new Map();
globalThis.testEnv = {
  DATA_KV: {
    get: async (name) => (rows.has(name) ? structuredClone(rows.get(name)) : null),
    put: async (name, data) => rows.set(name, JSON.parse(data)),
  },
};
registerHooks({
  resolve(name, context, next) {
    if (name === "next/server") return next("next/server.js", context);
    if (name === "@opennextjs/cloudflare") {
      return { shortCircuit: true, url: "data:text/javascript,export function getCloudflareContext(){return {env:globalThis.testEnv}}" };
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

const { createSessionToken } = await import("../lib/wallet-auth.ts");
const route = await import("../app/api/mirrors/route.ts");
const { watcherTick, keeperTick } = await import("../workers/pipeline-cron.mjs");
const user = "0x" + "c3".repeat(20);
process.env.SESSION_SECRET = crypto.randomUUID();
const token = await createSessionToken(user, "evm", process.env.SESSION_SECRET);
const alphaWallet = "TTURSzCLDgaD2nWC6dd3LinNFX8CN1wzsa";
const paper = { alphaWallet, chain: "tron", mode: "paper" };

async function request(method, body, status = 200, query = "", signedIn = true) {
  const headers = { "content-type": "application/json" };
  if (signedIn) headers.cookie = "am_session=" + token;
  const response = await route[method](new Request("https://alphamirror.trade/api/mirrors" + query, {
    method, headers, body: JSON.stringify(body),
  }));
  const data = await response.json();
  assert.equal(response.status, status, JSON.stringify({ method, body, data }));
  return data;
}

test("TRON paper mirrors default to TRON and support the dashboard lifecycle", async () => {
  rows.clear();
  await request("POST", paper, 401, "", false);
  const { mirror } = await request("POST", { ...paper, perTradeCapUsd: 75 });
  assert.equal(mirror.alphaWallet, alphaWallet);
  assert.equal(mirror.mode, "paper");
  assert.equal(mirror.status, "active");
  assert.equal(mirror.userAddress, user);
  assert.equal(mirror.perTradeCapUsd, 75);
  assert.deepEqual(mirror.allowedChains, ["tron"]);
  const { id } = mirror;
  const list = async () => (await request("GET", undefined, 200, "?user=" + user)).mirrors;
  assert.deepEqual(await list(), [mirror]);
  const paused = await request("PATCH", { ids: [id], userAddress: user, status: "paused" });
  assert.deepEqual(paused.updated, [{ ...mirror, status: "paused" }]);
  const resumed = await request("PATCH", { ...paused.updated[0], status: "active" });
  assert.deepEqual(resumed.mirror, mirror);
  await request("PATCH", { id, status: "paused" });
  const bulkResume = await request("PATCH", { ids: [id], status: "active" });
  assert.deepEqual(bulkResume.updated, [mirror]);
  assert.deepEqual(await list(), [mirror]);
  const deleted = await request("DELETE", { ids: [id], userAddress: user }, 200, "?ids=" + id);
  assert.deepEqual(deleted.removed, [id]);
  assert.deepEqual(await list(), []);
  const inferred = await request("POST", { alphaWallet, mode: "paper" });
  assert.deepEqual(inferred.mirror.allowedChains, ["tron"]);
});

test("POST and PATCH reject invalid TRON targets, missing TRON and live mode without changing storage", async () => {
  rows.clear();
  const { mirror } = await request("POST", { alphaWallet, mode: "paper" });
  assert.deepEqual(mirror.allowedChains, ["tron"]);
  const { id } = mirror;
  const badChecksum = alphaWallet.slice(0, -1) + "b";
  for (const change of [
    { alphaWallet: badChecksum },
    { alphaWallet: "T123" },
    { alphaWallet: user, chain: "tron" },
    { chain: "base" },
    { allowedChains: [] },
    { allowedChains: ["base"] },
    { mode: "live" },
  ]) {
    await request("POST", { ...paper, ...change }, 400);
    await request("PATCH", { id, ...change }, 400);
  }
  await request("POST", { alphaWallet: badChecksum, mode: "paper" }, 400);
  await request("POST", { alphaWallet, mode: "live" }, 400);
  await request("POST", { alphaWallet: user, allowedChains: ["tron"] }, 400);
  await request("PATCH", { ids: [id], status: "paused", mode: "live" }, 400);
  await request("PATCH", { id, alphaWallet: user, chain: "base", allowedChains: ["base"] }, 400);
  assert.deepEqual((await request("GET")).mirrors, [mirror]);
});

const source = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("TRON copy branch shows both the paper mirror and the direct DEX panel", () => {
  const page = source("app/copy/[address]/page.tsx");
  const branch = page.split("if (isTronAddress(address))")[1]?.split("if (isSolanaAddress(address))")[0];
  assert.match(branch, /<TronPaperMirrorPanel\s+alphaAddress=\{address\}/);
  assert.match(branch, /<TronDirectDexPanel\s+alphaAddress=\{address\}/);
});

test("TRON panel posts a capped paper mirror, prompts on 401 and opens the dashboard on success", () => {
  const panel = source("components/TronPaperMirrorPanel.tsx");
  for (const hook of ["tron-paper-panel", "tron-paper-mirror-button", "tron-paper-cap"]) {
    assert.ok(panel.includes(`data-testid="${hook}"`), hook);
  }
  assert.match(panel, /no funds move/i);
  assert.match(panel, /walletFetch\("\/api\/mirrors",\s*\{\s*method: "POST"/);
  assert.match(panel, /alphaWallet: alphaAddress/);
  assert.match(panel, /chain: "tron"/);
  assert.match(panel, /mode: "paper"/);
  assert.match(panel, /allowedChains: \["tron"\]/);
  assert.match(panel, /perTradeCapUsd: cap/);
  assert.match(panel, /dailyCapUsd: cap \* 4/);
  assert.match(panel, /userRatioPct: 100/);
  assert.match(panel, /res.status === 401\)\s*\{\s*setNeedsSignIn\(true\);\s*return;/);
  assert.match(panel, /needsSignIn &&[\s\S]*data-testid="tron-paper-signin"[\s\S]*sign in/i);
  assert.match(panel, /if \(!res.ok\) throw[\s\S]*router.push\("\/dashboard"\)/);
});

test("TRON executions link to the transaction on TronScan", () => {
  const dashboard = source("app/dashboard/page.tsx");
  assert.match(dashboard, /execution.txHash \|\| \(tron \? execution.alphaTxHash/);
  assert.match(dashboard, /execution.chain === "tron"[\s\S]*https:\/\/tronscan.org\/#\/transaction\/\$\{txHash\}/);
});

test("a TRON mirror simulates new watcher activity in TRX and preserves the source hash", async () => {
  rows.clear();
  const { mirror } = await request("POST", { ...paper, perTradeCapUsd: 75, userRatioPct: 100 });
  const kv = globalThis.testEnv.DATA_KV;
  const data = [{ txID: "a".repeat(64) }];
  const poll = () => watcherTick(kv, {}, { fetchImpl: async () => Response.json({ data }) });
  assert.equal(await poll(), 0);
  data.unshift({ txID: "b".repeat(64) });
  assert.equal(await poll(), 1);
  assert.equal(await keeperTick(kv, {}), 1);
  const [fill] = rows.get("mirror-executions.json");
  assert.equal(fill.mirrorId, mirror.id);
  assert.equal(fill.chain, "tron");
  assert.equal(fill.mode, "paper");
  assert.equal(fill.status, "simulated");
  assert.equal(fill.tradeUsd, 75);
  assert.equal(fill.paperAsset, "TRX");
  assert.equal(fill.alphaTxHash, data[0].txID);
  assert.equal(fill.txHash, undefined);
});

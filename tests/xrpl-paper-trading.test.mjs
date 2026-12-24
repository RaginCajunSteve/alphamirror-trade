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

const auth = await import("../lib/wallet-auth.ts");
const mirrorsRoute = await import("../app/api/mirrors/route.ts");
const fillRoute = await import("../app/api/mirrors/xrpl-paper-fill/route.ts");
const paper = await import("../workers/paper-pnl.mjs");
const pipeline = await import("../workers/pipeline-cron.mjs");

const SECRET = process.env.SESSION_SECRET = "xrpl-paper-test-" + crypto.randomUUID();
const USER = "0x" + "c3".repeat(20);
const XRPL_ALPHA = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const XRPL_HASH = "A".repeat(64);
const kv = () => globalThis.testEnv.DATA_KV;

async function cookie() {
  const token = await auth.createSessionToken(USER, "evm", SECRET);
  return { cookie: "am_session=" + token, "content-type": "application/json" };
}

function post(path, body, headers = { "content-type": "application/json" }) {
  return new Request("https://alphamirror.trade" + path, { method: "POST", headers, body: JSON.stringify(body) });
}

function reset() {
  rows.clear();
  rows.set("mirrors.json", []);
  rows.set("mirror-queue.json", []);
  rows.set("mirror-executions.json", []);
  rows.set("subscriptions.json", []);
}

/** Mock Alchemy Prices (by-symbol) and XRPL public book_offers. */
function mockPrices({ xrp = null, rlusdPerXrp = null, alchemyFail = false, xrplFail = false } = {}) {
  const calls = [];
  const impl = async (url, init = {}) => {
    const u = String(url);
    calls.push(u.replace(/prices\/v1\/[^/]+/, "prices/v1/<key>"));
    if (u.includes("alchemy.com")) {
      if (alchemyFail) throw new Error("alchemy down");
      const symbols = new URL(u).searchParams.getAll("symbols");
      return Response.json({ data: symbols.map((s) => ({ symbol: s, prices: s === "XRP" && xrp != null ? [{ currency: "usd", value: String(xrp) }] : [] })) });
    }
    if (u.includes("xrplcluster.com") || u.includes("ripple.com")) {
      if (xrplFail) throw new Error("xrpl down");
      const offers = rlusdPerXrp == null ? [] : [{
        TakerGets: { currency: "524C555344000000000000000000000000000000", issuer: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De", value: String(rlusdPerXrp * 100) },
        TakerPays: "100000000",
        owner_funds: String(rlusdPerXrp * 100),
      }];
      return Response.json({ result: { status: "success", offers } });
    }
    void init;
    throw new Error("unexpected fetch " + u);
  };
  return { impl, calls };
}

test("POST /api/mirrors accepts chain xrpl + mode paper for an r... alpha and defaults allowedChains to [xrpl]", async () => {
  reset();
  assert.equal((await mirrorsRoute.POST(post("/api/mirrors", { alphaWallet: XRPL_ALPHA, chain: "xrpl", mode: "paper" }))).status, 401);
  const res = await mirrorsRoute.POST(post("/api/mirrors", { alphaWallet: XRPL_ALPHA, chain: "xrpl", mode: "paper", perTradeCapUsd: 100 }, await cookie()));
  assert.equal(res.status, 200);
  const { mirror } = await res.json();
  assert.equal(mirror.alphaWallet, XRPL_ALPHA);
  assert.equal(mirror.mode, "paper");
  assert.deepEqual(mirror.allowedChains, ["xrpl"]);
  assert.equal(mirror.userAddress, USER);
  assert.equal(rows.get("mirrors.json").length, 1);

  // Without the chain shorthand an XRPL alpha still targets xrpl.
  const res2 = await mirrorsRoute.POST(post("/api/mirrors", { alphaWallet: XRPL_ALPHA, mode: "paper" }, await cookie()));
  assert.deepEqual((await res2.json()).mirror.allowedChains, ["xrpl"]);
});

test("POST /api/mirrors rejects mismatched XRPL chain / address combinations", async () => {
  reset();
  const h = await cookie();
  assert.equal((await mirrorsRoute.POST(post("/api/mirrors", { alphaWallet: "0x" + "a1".repeat(20), chain: "xrpl", mode: "paper" }, h))).status, 400);
  assert.equal((await mirrorsRoute.POST(post("/api/mirrors", { alphaWallet: XRPL_ALPHA, chain: "base", mode: "paper" }, h))).status, 400);
  assert.equal((await mirrorsRoute.POST(post("/api/mirrors", { alphaWallet: XRPL_ALPHA, allowedChains: ["base"], mode: "paper" }, h))).status, 400);
  // EVM mirrors keep the existing default chains.
  const evm = await mirrorsRoute.POST(post("/api/mirrors", { alphaWallet: "0x" + "a1".repeat(20), mode: "paper" }, h));
  assert.equal(evm.status, 200);
  assert.ok(!(await evm.json()).mirror.allowedChains.includes("xrpl"));
});

test("paperAssetFor maps XRPL to XRP and resolves a live XRP/USD price (Alchemy, then XRPL DEX fallback)", async (t) => {
  const asset = paper.paperAssetFor({}, "xrpl");
  assert.deepEqual(asset, { kind: "native", chain: "xrpl", tokenAddress: null, symbol: "XRP" });
  assert.equal(paper.paperAssetFor({ tokenAddress: "rSomething" }, "xrpl").symbol, "XRP");

  let m = mockPrices({ xrp: 0.7673, rlusdPerXrp: 0.77 });
  t.mock.method(globalThis, "fetch", m.impl);
  let prices = await paper.fetchPaperPrices([asset], "key");
  assert.equal(prices.get(paper.assetKey(asset)), 0.7673);
  assert.equal(paper.priceSourceOf(prices, asset), "alchemy-prices");
  assert.ok(!m.calls.some((u) => u.includes("xrpl")));

  globalThis.fetch = mockPrices({ xrp: null, rlusdPerXrp: 0.7681 }).impl;
  prices = await paper.fetchPaperPrices([asset], "key");
  assert.equal(prices.get(paper.assetKey(asset)), 0.7681);
  assert.equal(paper.priceSourceOf(prices, asset), "xrpl-dex-rlusd");

  globalThis.fetch = mockPrices({ xrplFail: false, rlusdPerXrp: 0.77 }).impl;
  prices = await paper.fetchPaperPrices([asset], undefined);
  assert.equal(prices.get(paper.assetKey(asset)), 0.77);

  globalThis.fetch = mockPrices({ alchemyFail: true, xrplFail: true }).impl;
  prices = await paper.fetchPaperPrices([asset], "key");
  assert.equal(prices.get(paper.assetKey(asset)), null);
});

test("paperEntryFields and markPaperExecutions for XRPL paper trades: profit, loss, unavailable", async (t) => {
  const asset = paper.paperAssetFor({}, "xrpl");
  const fill = paper.paperEntryFields({ tradeUsd: 100, asset, priceUsd: 2 });
  assert.equal(fill.paperAsset, "XRP");
  assert.equal(fill.entryPriceUsd, 2);
  assert.equal(fill.pnlUsd, -0.3); // 0.30% simulated cost
  const none = paper.paperEntryFields({ tradeUsd: 100, asset, priceUsd: null });
  assert.equal(none.pnlUsd, 0);
  assert.equal(none.priceSource, "unavailable");

  const base = { mirrorId: "m", userAddress: USER, alphaWallet: XRPL_ALPHA, chain: "xrpl", mode: "paper", status: "simulated", tradeUsd: 100 };
  let rowsX = [{ ...base, id: "p", ...fill }];
  t.mock.method(globalThis, "fetch", mockPrices({ xrp: 2.2 }).impl);
  assert.equal(await paper.markPaperExecutions(rowsX, { ALCHEMY_API_KEY: "k" }), 1);
  assert.equal(rowsX[0].markPriceUsd, 2.2);
  assert.equal(rowsX[0].pnlUsd, 9.7); // +10% of $100 minus $0.30
  assert.equal(rowsX[0].priceSource, "alchemy-prices");

  rowsX = [{ ...base, id: "l", ...fill }];
  globalThis.fetch = mockPrices({ xrp: null, rlusdPerXrp: 1.8 }).impl;
  await paper.markPaperExecutions(rowsX, { ALCHEMY_API_KEY: "k" });
  assert.equal(rowsX[0].markPriceUsd, 1.8);
  assert.equal(rowsX[0].pnlUsd, -10.3); // -10% of $100 minus $0.30
  assert.equal(rowsX[0].priceSource, "xrpl-dex-rlusd");

  rowsX = [{ ...base, id: "u", ...none }];
  globalThis.fetch = mockPrices({ alchemyFail: true, xrplFail: true }).impl;
  await paper.markPaperExecutions(rowsX, { ALCHEMY_API_KEY: "k" });
  assert.equal(rowsX[0].pnlUsd, 0);
  assert.equal(rowsX[0].priceSource, "unavailable");
});

test("keeperTick creates a priced XRPL paper fill from a queued XRPL alpha trade", async (t) => {
  reset();
  rows.set("mirrors.json", [
    { id: "m-xrpl", userAddress: USER, alphaWallet: XRPL_ALPHA, status: "active", mode: "paper",
      perTradeCapUsd: 100, dailyCapUsd: 500, userRatioPct: 50, allowedChains: ["xrpl"] },
    { id: "m-xrpl-paused", userAddress: USER, alphaWallet: XRPL_ALPHA, status: "paused", mode: "paper",
      perTradeCapUsd: 100, dailyCapUsd: 500, userRatioPct: 50, allowedChains: ["xrpl"] },
  ]);
  rows.set("mirror-queue.json", [{ id: "mq-x1", alphaWallet: XRPL_ALPHA, chain: "xrpl", newTransfers: 1, status: "queued",
    timestamp: new Date().toISOString(), txHash: XRPL_HASH, txType: "OfferCreate", executionMode: "paper" }]);
  t.mock.method(globalThis, "fetch", mockPrices({ xrp: 0.75 }).impl);
  assert.equal(await pipeline.keeperTick(kv(), { ALCHEMY_API_KEY: "test" }), 1);
  const execs = rows.get("mirror-executions.json");
  assert.equal(execs.length, 1);
  const [exec] = execs;
  assert.equal(exec.mirrorId, "m-xrpl");
  assert.equal(exec.chain, "xrpl");
  assert.equal(exec.mode, "paper");
  assert.equal(exec.status, "simulated");
  assert.equal(exec.tradeUsd, 50);
  assert.equal(exec.paperAsset, "XRP");
  assert.equal(exec.entryPriceUsd, 0.75);
  assert.equal(exec.pnlUsd, -0.15);
  assert.equal(exec.priceSource, "alchemy-prices");
  assert.match(exec.paperLabel, /Paper \/ Simulated/);
  assert.equal(exec.txHash, undefined);
  assert.equal(rows.get("mirror-queue.json")[0].status, "simulated");

  // Later mark via the XRPL DEX fallback: XRP 0.75 -> 0.825 = +10% of $50 = $5 minus $0.15.
  globalThis.fetch = mockPrices({ alchemyFail: true, rlusdPerXrp: 0.825 }).impl;
  assert.equal(await pipeline.markOpenPaperTrades(kv(), { ALCHEMY_API_KEY: "test" }), 1);
  const marked = rows.get("mirror-executions.json")[0];
  assert.equal(marked.pnlUsd, 4.85);
  assert.equal(marked.priceSource, "xrpl-dex-rlusd");
});

test("keeperTick XRPL paper fill with no reachable price feed records unavailable, never random", async (t) => {
  reset();
  rows.set("mirrors.json", [{ id: "m-xrpl", userAddress: USER, alphaWallet: XRPL_ALPHA, status: "active", mode: "paper",
    perTradeCapUsd: 100, dailyCapUsd: 500, userRatioPct: 100, allowedChains: ["xrpl"] }]);
  rows.set("mirror-queue.json", [{ id: "mq-x2", alphaWallet: XRPL_ALPHA, chain: "xrpl", newTransfers: 1, status: "queued", timestamp: new Date().toISOString() }]);
  t.mock.method(globalThis, "fetch", mockPrices({ alchemyFail: true, xrplFail: true }).impl);
  await pipeline.keeperTick(kv(), { ALCHEMY_API_KEY: "test" });
  const [exec] = rows.get("mirror-executions.json");
  assert.equal(exec.pnlUsd, 0);
  assert.equal(exec.priceSource, "unavailable");
  const src = readFileSync(new URL("../workers/paper-pnl.mjs", import.meta.url), "utf8");
  assert.equal(src.includes("Math.random"), false);
});

test("instant XRPL paper fill endpoint records a simulated execution on the user's paper mirror", async (t) => {
  reset();
  // CI has no ALCHEMY_API_KEY; set a dummy so the mocked Alchemy Prices path is exercised.
  const prevAlchemyKey = process.env.ALCHEMY_API_KEY;
  process.env.ALCHEMY_API_KEY = "test";
  t.after(() => {
    if (prevAlchemyKey === undefined) delete process.env.ALCHEMY_API_KEY;
    else process.env.ALCHEMY_API_KEY = prevAlchemyKey;
  });
  const body = { alphaWallet: XRPL_ALPHA, pairId: "xrp-rlusd", amountIn: 100, estimatedOut: 76.5, quoteSource: "book_offers", slippagePct: 1 };
  assert.equal((await fillRoute.POST(post("/api/mirrors/xrpl-paper-fill", body))).status, 401);
  assert.equal((await fillRoute.POST(post("/api/mirrors/xrpl-paper-fill", { ...body, alphaWallet: "0x" + "a1".repeat(20) }, await cookie()))).status, 400);

  t.mock.method(globalThis, "fetch", mockPrices({ xrp: 0.7673 }).impl);
  const res = await fillRoute.POST(post("/api/mirrors/xrpl-paper-fill", body, await cookie()));
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.createdMirror, true);
  assert.deepEqual(json.mirror.allowedChains, ["xrpl"]);
  const ex = json.execution;
  assert.equal(ex.chain, "xrpl");
  assert.equal(ex.mode, "paper");
  assert.equal(ex.status, "simulated");
  assert.equal(ex.tradeUsd, 76.73);
  assert.equal(ex.entryPriceUsd, 0.7673);
  assert.equal(ex.pnlUsd, -0.23);
  assert.equal(ex.paperLabel, "Paper / Simulated — no on-chain XRPL transaction");
  assert.equal(ex.txHash, undefined);
  assert.equal(rows.get("mirror-executions.json").length, 1);

  // Buy XRP with RLUSD: input is already USD. Reuses the existing paper mirror.
  const buy = await fillRoute.POST(post("/api/mirrors/xrpl-paper-fill", { ...body, pairId: "rlusd-xrp", amountIn: 50 }, await cookie()));
  const bj = await buy.json();
  assert.equal(bj.createdMirror, false);
  assert.equal(bj.execution.tradeUsd, 50);
  assert.equal(bj.execution.mirrorId, json.mirror.id);
});

test("XrplCopyPanel offers Paper / Live toggle and keeps live signing controls", () => {
  const src = readFileSync(new URL("../components/XrplCopyPanel.tsx", import.meta.url), "utf8");
  for (const needle of ["Paper (Simulated)", "Live (Client-Signed XRPL)", "Start Automated XRPL Paper Mirror",
    "Simulate Instant Paper Fill", "Paper / Simulated — no on-chain XRPL transaction",
    "Connect Crossmark", "Connect GemWallet", "Mirror Now (Sign XRPL OfferCreate)", "runXrplPreflight"]) {
    assert.ok(src.includes(needle), needle);
  }
});

test("startXrplPaperMirror navigates to /dashboard after the mirror is saved", () => {
  const src = readFileSync(new URL("../components/XrplCopyPanel.tsx", import.meta.url), "utf8");
  assert.ok(src.includes('import { useRouter } from "next/navigation";'), "uses next/navigation router");
  const start = src.indexOf("async function startXrplPaperMirror()");
  const end = src.indexOf("async function simulateXrplPaperFill()");
  assert.ok(start > 0 && end > start);
  const body = src.slice(start, end);
  const saved = body.indexOf("if (!res.ok) throw new Error");
  const push = body.indexOf('router.push("/dashboard")');
  assert.ok(push > saved && saved > 0, "router.push(\"/dashboard\") runs after a successful POST /api/mirrors");
  // 401 keeps the user on the page and shows the inline sign-in instead of redirecting.
  const unauth = body.indexOf("res.status === 401");
  assert.ok(unauth > 0 && unauth < push);
  assert.ok(body.slice(unauth, saved).includes("setPaperNeedsSignIn(true)"));
  assert.ok(!body.slice(unauth, saved).includes("router.push"));
});

test("section-1 feedback (status, error, inline sign-in) renders under the Start button, before section 2", () => {
  const src = readFileSync(new URL("../components/XrplCopyPanel.tsx", import.meta.url), "utf8");
  const button = src.indexOf("Start Automated XRPL Paper Mirror");
  const feedback = src.indexOf('data-testid="xrpl-paper-mirror-feedback"');
  const section2 = src.indexOf("2. Simulate an instant paper fill");
  const fillButton = src.indexOf("Simulate Instant Paper Fill");
  const fillFeedback = src.indexOf('data-testid="xrpl-paper-fill-feedback"');
  assert.ok(button > 0 && feedback > button, "section-1 feedback comes after the Start button");
  assert.ok(section2 > feedback, "section-1 feedback comes before section 2");
  assert.ok(fillFeedback > fillButton && fillButton > section2, "section-2 fill feedback stays inside section 2");
  const s1 = src.slice(feedback, section2);
  assert.ok(s1.includes("paperNeedsSignIn && <PaperInlineSignIn"));
  assert.ok(s1.includes("{paperErr &&"));
  assert.ok(s1.includes("{paperMsg &&"));
  const s2 = src.slice(fillFeedback);
  assert.ok(s2.includes("fillNeedsSignIn && <PaperInlineSignIn"));
  // No shared feedback block left below section 2.
  assert.ok(!src.includes("{paperNeedsSignIn && (\n"));
  // Inline sign-in: connected wallet gets a Sign message to continue button; otherwise a connect prompt.
  const inline = src.slice(src.indexOf("function PaperInlineSignIn("), src.indexOf("const PAPER_SIM_COST_BPS"));
  assert.ok(inline.includes("useWalletAddress()"));
  assert.ok(inline.includes("useWalletAuth(address)"));
  assert.ok(inline.includes("Sign message to continue"));
  assert.ok(inline.includes("Connect and sign in on the dashboard"));
});

test("/dashboard lists XRPL paper mirrors without filtering them out", async () => {
  reset();
  const created = await mirrorsRoute.POST(post("/api/mirrors", {
    alphaWallet: XRPL_ALPHA, chain: "xrpl", mode: "paper", allowedChains: ["xrpl"], perTradeCapUsd: 100,
  }, await cookie()));
  assert.equal(created.status, 200);
  const list = await mirrorsRoute.GET(new Request("https://alphamirror.trade/api/mirrors", { headers: await cookie() }));
  assert.equal(list.status, 200);
  const { mirrors } = await list.json();
  const xrpl = mirrors.find((m) => m.alphaWallet === XRPL_ALPHA);
  assert.ok(xrpl, "XRPL paper mirror is returned by GET /api/mirrors");
  assert.equal(xrpl.mode, "paper");
  assert.deepEqual(xrpl.allowedChains, ["xrpl"]);

  const dash = readFileSync(new URL("../app/dashboard/page.tsx", import.meta.url), "utf8");
  // Dashboard stores the API list as-is and renders every mirror.
  assert.ok(dash.includes("setMirrors(nextMirrors);"));
  assert.ok(dash.includes("{mirrors.map((mirror) => ("));
  assert.ok(!/setMirrors\([^)]*filter/.test(dash), "dashboard does not filter mirrors by chain");
  assert.ok(!/mirrors\.filter\([^)]*(chain|xrpl|0x)/.test(dash.slice(dash.indexOf("{mirrors.map"), dash.indexOf("{mirrors.map") + 4000)));
});

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";

registerHooks({
  resolve(name, context, next) {
    if (name === "next/server") return next("next/server.js", context);
    if (name === "next/og") return next("next/og.js", context);
    if (name.startsWith("@/")) {
      const base = "../" + name.slice(2);
      const ext = /\.[mt]js$|\.tsx?$/.test(name) ? "" : ".ts";
      return next(new URL(base + ext, import.meta.url).href, context);
    }
    if (name.startsWith(".") && context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href)
        && !/\.[mt]js$|\.tsx?$/.test(name)) {
      return next(name + ".ts", context);
    }
    return next(name, context);
  },
});

const src = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

// ---------- public/_headers ----------
test("public/_headers makes hashed /_next/static assets immutable for a year", () => {
  const text = src("public/_headers");
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  const idx = lines.indexOf("/_next/static/*");
  assert.ok(idx >= 0, "rule for /_next/static/* exists");
  assert.match(lines[idx + 1], /^Cache-Control:\s*public,\s*max-age=31536000,\s*immutable$/);
});

// ---------- maintenance banner status cache ----------
const statusCache = await import("../lib/ops/status-cache.ts");

test("banner status is cached in-isolate for the TTL and reloads after it expires", async () => {
  statusCache.resetBannerPublicStatusCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    return { operational: true, headline: "h" + loads, maintenance: null, lastCheckedAt: null, expectedBackAt: null };
  };
  const t0 = 1_000_000;
  const a = await statusCache.getBannerPublicStatus({ now: t0, load });
  const b = await statusCache.getBannerPublicStatus({ now: t0 + 10_000, load });
  assert.equal(loads, 1);
  assert.equal(b, a);
  const c = await statusCache.getBannerPublicStatus({ now: t0 + statusCache.BANNER_STATUS_TTL_MS + 1, load });
  assert.equal(loads, 2);
  assert.equal(c.headline, "h2");
  assert.ok(statusCache.BANNER_STATUS_TTL_MS >= 30_000 && statusCache.BANNER_STATUS_TTL_MS <= 60_000);
});

test("concurrent banner renders share one status load, and failures are not cached", async () => {
  statusCache.resetBannerPublicStatusCache();
  let loads = 0;
  const load = async () => {
    loads += 1;
    await new Promise((r) => setTimeout(r, 5));
    return { operational: true, headline: "ok", maintenance: null, lastCheckedAt: null, expectedBackAt: null };
  };
  await Promise.all([1, 2, 3].map(() => statusCache.getBannerPublicStatus({ now: 5, load })));
  assert.equal(loads, 1);

  statusCache.resetBannerPublicStatusCache();
  let attempts = 0;
  const flaky = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("kv down");
    return { operational: true, headline: "ok", maintenance: null, lastCheckedAt: null, expectedBackAt: null };
  };
  await assert.rejects(statusCache.getBannerPublicStatus({ now: 5, load: flaky }), /kv down/);
  const ok = await statusCache.getBannerPublicStatus({ now: 6, load: flaky });
  assert.equal(ok.headline, "ok");
  assert.equal(attempts, 2);
});

test("cached banner status still carries an active maintenance window", async () => {
  statusCache.resetBannerPublicStatusCache();
  const maintenance = { id: "m1", title: "DB upgrade", status: "in_progress", expectedEndAt: null };
  const load = async () => ({ operational: false, headline: "DB upgrade", maintenance, lastCheckedAt: null, expectedBackAt: null });
  await statusCache.getBannerPublicStatus({ now: 1, load });
  const again = await statusCache.getBannerPublicStatus({ now: 2, load });
  assert.equal(again.maintenance.status, "in_progress");
  assert.match(src("components/MaintenanceBanner.tsx"), /getBannerPublicStatus\(\)/);
  assert.match(src("components/MaintenanceBanner.tsx"), /if \(!status\.maintenance\) return null;/);
});

// ---------- zod-free address helpers ----------
test("lib/address-format.mjs has no zod dependency and behaves exactly like lib/validation.ts", async () => {
  assert.doesNotMatch(src("lib/address-format.mjs"), /^\s*import\s/m);
  assert.match(src("components/LeaderboardTable.tsx"), /from "@\/lib\/address-format\.mjs"/);
  assert.doesNotMatch(src("components/LeaderboardTable.tsx"), /from "@\/lib\/validation"/);
  const fmt = await import("../lib/address-format.mjs");
  const val = await import("../lib/validation.ts");
  const samples = [
    "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh",
    "  rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe ",
    "rZZZZZZZZZZZZZZZZZZZZZZZZZ",
    "0x1111111111111111111111111111111111111111",
    "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
    "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
    "So11111111111111111111111111111111111111112",
    "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
    "G" + "A".repeat(55),
    "",
    "not-an-address",
  ];
  for (const name of ["isXrplAddress", "isValidXrplClassicAddress", "isTronAddress", "isSolanaAddress", "isStellarAddress", "detectAddressChain"]) {
    assert.equal(typeof fmt[name], "function", name);
    for (const a of samples) assert.equal(fmt[name](a), val[name](a), name + " " + JSON.stringify(a));
  }
  for (const name of ["EVM_ADDRESS_RE", "SOLANA_ADDRESS_RE", "XRPL_ADDRESS_RE", "TRON_ADDRESS_RE", "STELLAR_ADDRESS_RE", "ALPHA_WALLET_RE"]) {
    assert.equal(String(fmt[name]), String(val[name]), name);
  }
  assert.equal(fmt.isXrplAddress("rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh"), true);
  assert.equal(fmt.isXrplAddress("0x1111111111111111111111111111111111111111"), false);
  assert.equal(fmt.detectAddressChain("0x1111111111111111111111111111111111111111"), "evm");
});

// ---------- /api/leaderboard payload ----------
test("/api/leaderboard omits equityCurve by default and keeps it with ?include=equityCurve", async () => {
  const { NextRequest } = await import("next/server");
  const route = await import("../app/api/leaderboard/route.ts");
  const res = await route.GET(new NextRequest("https://alphamirror.trade/api/leaderboard?window=90d"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.wallets));
  for (const w of body.wallets) assert.equal("equityCurve" in w, false);
  const full = await route.GET(new NextRequest("https://alphamirror.trade/api/leaderboard?window=90d&include=equityCurve"));
  const fullBody = await full.json();
  assert.equal(fullBody.wallets.length, body.wallets.length);
  if (fullBody.wallets.length) assert.equal("equityCurve" in fullBody.wallets[0], true);
  // other fields unchanged
  if (body.wallets.length) {
    const { equityCurve, ...rest } = fullBody.wallets[0];
    void equityCurve;
    assert.deepEqual(body.wallets[0], rest);
  }
});

test("leaderboard page preloads the default 90d API request", () => {
  const page = src("app/leaderboard/page.tsx");
  assert.match(page, /rel="preload"/);
  assert.match(page, /href="\/api\/leaderboard\?window=90d"/);
  assert.match(page, /as="fetch"/);
  assert.doesNotMatch(page, /^"use client"/);
});

// ---------- wallet page + transfer history concurrency ----------
test("wallet page starts holdings and transfer-history lookups concurrently", () => {
  const page = src("app/wallet/[address]/page.tsx");
  assert.match(page, /await Promise\.all\(\[\s*getBinanceHoldings\(/);
  assert.doesNotMatch(page, /const binanceHoldings = await getBinanceHoldings/);
  assert.doesNotMatch(page, /: await getWalletTransferHistory/);
  assert.doesNotMatch(page, /: await getAlchemyPortfolio/);
});

const {
  getWalletTransferHistory,
  resetWalletTransferHistoryCache,
} = await import("../lib/indexer/wallet-transfer-history.ts");

const address = "0x1111111111111111111111111111111111111111";
const other = "0x2222222222222222222222222222222222222222";

function transfer(chainHost, hash) {
  return {
    hash,
    uniqueId: hash + ":erc20",
    from: other,
    to: address,
    asset: "USDC",
    category: "erc20",
    blockNum: "0x10",
    rawContract: { value: "0x0de0b6b3a7640000", address: "0xtoken", decimal: "0x12" },
    metadata: { blockTimestamp: "2026-12-01T00:00:00.000Z" },
    host: chainHost,
  };
}

test("wallet transfer history fetches chains concurrently", async (t) => {
  resetWalletTransferHistoryCache();
  let inflight = 0;
  let maxInflight = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    await new Promise((r) => setTimeout(r, 30));
    inflight -= 1;
    const host = new URL(String(url)).host;
    return Response.json({ result: { transfers: [transfer(host, "0x" + host.slice(0, 3))] } });
  });
  const previous = process.env.ALCHEMY_API_KEY;
  process.env.ALCHEMY_API_KEY = "test-key";
  try {
    const started = Date.now();
    const result = await getWalletTransferHistory(address, ["ethereum", "base", "arbitrum"]);
    const elapsed = Date.now() - started;
    assert.equal(result?.source, "alchemy");
    assert.ok(result.transfers.length >= 3, "rows from all chains");
    assert.deepEqual(new Set(result.transfers.map((r) => r.chain)), new Set(["ethereum", "base", "arbitrum"]));
    // Sequential would keep at most 2 requests in flight (outbound + inbound of one chain).
    assert.ok(maxInflight > 2, "chains overlap, max in flight " + maxInflight);
    assert.ok(elapsed < 150, "elapsed " + elapsed);
  } finally {
    if (previous === undefined) delete process.env.ALCHEMY_API_KEY;
    else process.env.ALCHEMY_API_KEY = previous;
    resetWalletTransferHistoryCache();
  }
});

test("concurrent chain fetch keeps per-chain error tolerance", async (t) => {
  resetWalletTransferHistoryCache();
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const host = new URL(String(url)).host;
    if (host.startsWith("base-")) return new Response("boom", { status: 500 });
    if (options?.method !== "POST") {
      // RPC fallback path for the failing chain: fail too.
      return new Response("rpc down", { status: 500 });
    }
    return Response.json({ result: { transfers: [transfer(host, "0xok")] } });
  });
  const previous = process.env.ALCHEMY_API_KEY;
  process.env.ALCHEMY_API_KEY = "test-key";
  try {
    const result = await getWalletTransferHistory(address, ["ethereum", "base"]);
    assert.equal(result?.source, "alchemy");
    assert.ok(result.transfers.some((r) => r.chain === "ethereum"));
  } finally {
    if (previous === undefined) delete process.env.ALCHEMY_API_KEY;
    else process.env.ALCHEMY_API_KEY = previous;
    resetWalletTransferHistoryCache();
  }
});

// ---------- /api/og edge cache ----------
const ogCache = await import("../lib/og-cache.ts");
const ogCard = await import("../lib/og-card.ts");

test("og cache key is derived from the validated spec and ignores junk params", () => {
  const a = ogCard.buildOgCardSpec(new URLSearchParams("type=site"));
  const b = ogCard.buildOgCardSpec(new URLSearchParams("type=bogus&x=random-" + Math.random()));
  assert.equal(ogCache.ogCacheKeyUrl(a), ogCache.ogCacheKeyUrl(b));
  const lb = ogCard.buildOgCardSpec(new URLSearchParams("type=leaderboard"));
  assert.notEqual(ogCache.ogCacheKeyUrl(a), ogCache.ogCacheKeyUrl(lb));
  const w1 = ogCard.buildOgCardSpec(new URLSearchParams("type=wallet&address=0x1111111111111111111111111111111111111111"));
  const w2 = ogCard.buildOgCardSpec(new URLSearchParams("type=wallet&address=0x2222222222222222222222222222222222222222"));
  assert.notEqual(ogCache.ogCacheKeyUrl(w1), ogCache.ogCacheKeyUrl(w2));
  const bad = ogCard.buildOgCardSpec(new URLSearchParams("type=wallet&address=<script>"));
  assert.equal(ogCache.ogCacheKeyUrl(bad), ogCache.ogCacheKeyUrl(a), "invalid wallet address falls back to site card");
});

test("og edge cache no-ops without caches.default and serves hits when present", async () => {
  assert.equal(ogCache.getEdgeCache({}), null);
  assert.equal(ogCache.getEdgeCache({ caches: {} }), null);
  assert.equal(await ogCache.matchOgCache(null, "https://alphamirror.trade/api/og?v=v1"), null);
  await ogCache.putOgCache(null, "https://alphamirror.trade/api/og?v=v1", new Response("x"));

  const store = new Map();
  const fake = {
    async match(req) { const v = store.get(req.url); return v ? v.clone() : undefined; },
    async put(req, res) { store.set(req.url, res); },
  };
  assert.equal(ogCache.getEdgeCache({ caches: { default: fake } }), fake);
  const key = ogCache.ogCacheKeyUrl(ogCard.buildOgCardSpec(new URLSearchParams("type=site")));
  assert.equal(await ogCache.matchOgCache(fake, key), null);
  await ogCache.putOgCache(fake, key, new Response("png-bytes", { status: 200, headers: { "Content-Type": "image/png" } }));
  const hit = await ogCache.matchOgCache(fake, key);
  assert.equal(hit.status, 200);
  assert.equal(hit.headers.get("X-OG-Cache"), "HIT");
  assert.equal(await hit.text(), "png-bytes");
  assert.match(store.get(key).headers.get("Cache-Control"), /s-maxage=86400/);

  // failing cache must not throw
  const broken = { async match() { throw new Error("nope"); }, async put() { throw new Error("nope"); } };
  assert.equal(await ogCache.matchOgCache(broken, key), null);
  await ogCache.putOgCache(broken, key, new Response("x"));
});

test("/api/og route renders normally in Node where caches.default is missing", async () => {
  const route = await import("../app/api/og/route.ts");
  const res = await route.GET(new Request("https://alphamirror.trade/api/og?type=site"));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Content-Type"), "image/png");
  assert.match(res.headers.get("Cache-Control"), /s-maxage=86400/);
  assert.equal(res.headers.get("X-OG-Cache"), null);
});

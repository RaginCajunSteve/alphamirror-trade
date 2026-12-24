import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const edge = await import("../lib/edge-cache.ts");
const { withEdgeCache, EDGE_CACHE_HEADER } = edge;
const src = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const BASE = "https://alphamirror.trade";

/** In-memory stand-in for caches.default. Stores clones, like the real Cache API. */
function memoryCache() {
  const store = new Map();
  return {
    store,
    puts: 0,
    async match(req) {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      this.puts++;
      store.set(req.url, res.clone());
    },
  };
}

function ctx() {
  const pending = [];
  return {
    pending,
    waitUntil(p) {
      pending.push(p);
    },
    async flush() {
      await Promise.all(pending.splice(0));
    },
  };
}

function originFactory(make) {
  const calls = [];
  const fn = async (req) => {
    calls.push(req);
    return make(req, calls.length);
  };
  fn.calls = calls;
  return fn;
}

const html = (body = "<html>ok</html>", headers = {}) =>
  new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "s-maxage=31536000",
      vary: "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch",
      ...headers,
    },
  });

async function run(req, origin, cache, c = ctx()) {
  const res = await withEdgeCache(req, c, origin, cache);
  await c.flush();
  return res;
}

const status = (res) => res.headers.get(EDGE_CACHE_HEADER);

test("allowlisted public HTML pages: MISS then HIT, origin called once", async () => {
  for (const path of ["/", "/leaderboard", "/pricing", "/support", "/privacy", "/terms"]) {
    const cache = memoryCache();
    const origin = originFactory(() => html("page " + path));
    const first = await run(new Request(BASE + path), origin, cache);
    assert.equal(status(first), "MISS", path);
    assert.equal(await first.text(), "page " + path);
    const second = await run(new Request(BASE + path), origin, cache);
    assert.equal(status(second), "HIT", path);
    assert.equal(await second.text(), "page " + path);
    assert.equal(second.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(second.headers.get("cache-control"), "public, max-age=0, must-revalidate, s-maxage=30");
    assert.equal(origin.calls.length, 1, path);
  }
});

test("stored HTML copy gets a short s-maxage and explicit max-age=0 instead of Next's one-year s-maxage", async () => {
  const cache = memoryCache();
  await run(new Request(BASE + "/"), originFactory(() => html()), cache);
  const [stored] = [...cache.store.values()];
  assert.equal(stored.headers.get("cache-control"), "public, max-age=0, must-revalidate, s-maxage=30");
  assert.match(stored.headers.get("cache-control"), /(?:^|,)\s*max-age=0\b/);
  assert.doesNotMatch(stored.headers.get("cache-control"), /max-age=14400/);
  assert.equal(stored.headers.get(EDGE_CACHE_HEADER), null);
});

test("MISS and HIT responses emit explicit max-age=0 alongside s-maxage", async () => {
  const cache = memoryCache();
  const origin = originFactory(() => html());
  const miss = await run(new Request(BASE + "/"), origin, cache);
  assert.equal(status(miss), "MISS");
  assert.equal(miss.headers.get("cache-control"), "public, max-age=0, must-revalidate, s-maxage=30");
  const hit = await run(new Request(BASE + "/"), origin, cache);
  assert.equal(status(hit), "HIT");
  assert.equal(hit.headers.get("cache-control"), "public, max-age=0, must-revalidate, s-maxage=30");
});

test("HIT rewrites a previously stored copy that omitted max-age", async () => {
  const cache = memoryCache();
  const origin = originFactory(() => html());
  await run(new Request(BASE + "/"), origin, cache);
  const [key, stored] = [...cache.store.entries()][0];
  const staleHeaders = new Headers(stored.headers);
  staleHeaders.set("Cache-Control", "public, s-maxage=30");
  cache.store.set(key, new Response(await stored.clone().text(), { status: 200, headers: staleHeaders }));
  const hit = await run(new Request(BASE + "/"), origin, cache);
  assert.equal(status(hit), "HIT");
  assert.equal(hit.headers.get("cache-control"), "public, max-age=0, must-revalidate, s-maxage=30");
});

test("signed-in session cookie bypasses: never served from cache, never stored", async () => {
  const cache = memoryCache();
  const origin = originFactory(() => html("anon"));
  await run(new Request(BASE + "/"), origin, cache); // warm anonymous entry
  assert.equal(cache.store.size, 1);

  const signedIn = originFactory(() => html("signed-in"));
  for (const cookie of ["am_session=abc", "am_ref=xyz; am_session=abc", "foo=1;am_session=abc; bar=2"]) {
    const res = await run(new Request(BASE + "/", { headers: { cookie } }), signedIn, cache);
    assert.equal(status(res), "BYPASS", cookie);
    assert.equal(await res.text(), "signed-in", cookie);
  }
  assert.equal(signedIn.calls.length, 3);
  assert.equal(cache.store.size, 1);
  assert.equal(await [...cache.store.values()][0].clone().text(), "anon");
});

test("non-session cookies such as am_ref do not bypass", async () => {
  const cache = memoryCache();
  const origin = originFactory(() => html());
  await run(new Request(BASE + "/", { headers: { cookie: "am_ref=abc" } }), origin, cache);
  const res = await run(new Request(BASE + "/", { headers: { cookie: "am_ref=abc" } }), origin, cache);
  assert.equal(status(res), "HIT");
});

test("cookie names that merely end with am_session do not count as the session cookie", async () => {
  const res = await run(
    new Request(BASE + "/", { headers: { cookie: "not_am_session=abc" } }),
    originFactory(() => html()),
    memoryCache(),
  );
  assert.equal(status(res), "MISS");
});

test("Authorization header bypasses", async () => {
  const cache = memoryCache();
  const origin = originFactory(() => html());
  await run(new Request(BASE + "/leaderboard"), origin, cache);
  const res = await run(
    new Request(BASE + "/leaderboard", { headers: { authorization: "Bearer token" } }),
    origin,
    cache,
  );
  assert.equal(status(res), "BYPASS");
  assert.equal(origin.calls.length, 2);
});

test("Next.js RSC / router requests bypass", async () => {
  const variants = [
    { headers: { RSC: "1" } },
    { headers: { "Next-Router-State-Tree": "%5B%22%22%5D" } },
    { headers: { "Next-Router-Prefetch": "1" } },
    { headers: { "Next-Router-Segment-Prefetch": "/_tree" } },
    { headers: { "Next-Url": "/leaderboard" } },
    { headers: { accept: "text/x-component" } },
    { url: "/pricing?_rsc=abc123" },
  ];
  for (const v of variants) {
    const cache = memoryCache();
    const origin = originFactory(() => html());
    await run(new Request(BASE + (v.url ?? "/pricing").split("?")[0]), origin, cache);
    const res = await run(new Request(BASE + (v.url ?? "/pricing"), { headers: v.headers ?? {} }), origin, cache);
    assert.equal(status(res), "BYPASS", JSON.stringify(v));
    assert.equal(cache.store.size, 1, JSON.stringify(v));
  }
});

test("client no-cache / no-store and Range requests bypass", async () => {
  for (const headers of [{ "cache-control": "no-cache" }, { "cache-control": "max-age=0" }, { pragma: "no-cache" }, { range: "bytes=0-10" }]) {
    const cache = memoryCache();
    const origin = originFactory(() => html());
    await run(new Request(BASE + "/terms"), origin, cache);
    const res = await run(new Request(BASE + "/terms", { headers }), origin, cache);
    assert.equal(status(res), "BYPASS", JSON.stringify(headers));
  }
});

test("non-GET/HEAD methods bypass", async () => {
  const cache = memoryCache();
  const res = await run(new Request(BASE + "/api/leaderboard", { method: "POST" }), originFactory(() => new Response("x")), cache);
  assert.equal(status(res), "BYPASS");
  assert.equal(cache.store.size, 0);
});

test("non-allowlisted routes are untouched (no header, never stored)", async () => {
  for (const path of [
    "/dashboard",
    "/wallet/0x0000000000000000000000000000000000000001",
    "/copy/0x0000000000000000000000000000000000000001",
    "/ops",
    "/how-it-works",
    "/api/auth/session",
    "/api/mirrors",
    "/api/mirror-queue",
    "/api/executions",
    "/api/subscriptions",
    "/api/stripe/checkout",
    "/api/webhooks/alchemy-address-activity",
    "/api/status",
    "/api/og?type=site",
    "/api/referral",
  ]) {
    const cache = memoryCache();
    const origin = originFactory(() => html("private"));
    await run(new Request(BASE + path), origin, cache);
    const res = await run(new Request(BASE + path), origin, cache);
    assert.equal(status(res), null, path);
    assert.equal(cache.store.size, 0, path);
    assert.equal(origin.calls.length, 2, path);
  }
});

test("responses with Set-Cookie, private/no-store/no-cache, or non-200 status are not stored", async () => {
  const cases = [
    () => html("c", { "set-cookie": "am_ref=abc; Path=/" }),
    () => html("p", { "cache-control": "private, max-age=60" }),
    () => html("n", { "cache-control": "no-store" }),
    () => html("nc", { "cache-control": "public, no-cache" }),
    () => new Response("missing", { status: 404, headers: { "content-type": "text/html" } }),
    () => new Response(null, { status: 308, headers: { location: BASE + "/" } }),
    () => new Response("err", { status: 500 }),
  ];
  for (const make of cases) {
    const cache = memoryCache();
    const origin = originFactory(make);
    const first = await run(new Request(BASE + "/support"), origin, cache);
    assert.equal(status(first), "MISS");
    assert.equal(cache.store.size, 0);
    await run(new Request(BASE + "/support"), origin, cache);
    assert.equal(origin.calls.length, 2);
  }
});

test("/status HTML sends private, no-store and therefore stays uncached", async () => {
  const cache = memoryCache();
  const origin = originFactory(() => html("status", { "cache-control": "private, no-cache, no-store, max-age=0, must-revalidate" }));
  await run(new Request(BASE + "/status"), origin, cache);
  const res = await run(new Request(BASE + "/status"), origin, cache);
  assert.equal(status(res), "MISS");
  assert.equal(cache.store.size, 0);
});

test("/api/leaderboard is cached per full query string", async () => {
  const cache = memoryCache();
  const origin = originFactory((req) =>
    Response.json({ url: req.url }, { headers: { "cache-control": "public, max-age=0, must-revalidate, s-maxage=120, stale-while-revalidate=600" } }),
  );
  const a1 = await run(new Request(BASE + "/api/leaderboard?window=90d"), origin, cache);
  assert.equal(status(a1), "MISS");
  const a2 = await run(new Request(BASE + "/api/leaderboard?window=90d"), origin, cache);
  assert.equal(status(a2), "HIT");
  assert.deepEqual(await a2.json(), { url: BASE + "/api/leaderboard?window=90d" });

  const b = await run(new Request(BASE + "/api/leaderboard?window=30d"), origin, cache);
  assert.equal(status(b), "MISS");
  const c = await run(new Request(BASE + "/api/leaderboard?window=90d&include=equityCurve"), origin, cache);
  assert.equal(status(c), "MISS");
  const d = await run(new Request(BASE + "/api/leaderboard?window=90d&chain=base"), origin, cache);
  assert.equal(status(d), "MISS");
  assert.equal(cache.store.size, 4);
  assert.equal([...cache.store.values()][0].headers.get("cache-control"), "public, max-age=0, must-revalidate, s-maxage=30");
  assert.equal(a2.headers.get("cache-control"), "public, max-age=0, must-revalidate, s-maxage=30");

  const refresh = await run(new Request(BASE + "/api/leaderboard?window=90d&refresh=1"), origin, cache);
  assert.equal(status(refresh), "BYPASS");
});

test("/api/leaderboard refresh responses (no-store) are not stored even without the bypass", async () => {
  const cache = memoryCache();
  const origin = originFactory(() => Response.json({}, { headers: { "cache-control": "no-store" } }));
  await run(new Request(BASE + "/api/leaderboard?window=90d"), origin, cache);
  assert.equal(cache.store.size, 0);
});

test("public config APIs are cached for 60 s", async () => {
  for (const path of ["/api/support-config", "/api/paymaster"]) {
    const cache = memoryCache();
    const origin = originFactory(() => Response.json({ ok: true }, { headers: { "cache-control": "public, max-age=0, s-maxage=60" } }));
    assert.equal(status(await run(new Request(BASE + path), origin, cache)), "MISS");
    assert.equal(status(await run(new Request(BASE + path), origin, cache)), "HIT");
    assert.equal([...cache.store.values()][0].headers.get("cache-control"), "public, max-age=0, must-revalidate, s-maxage=60");
  }
});

test("/api/paymaster POST is never cached", async () => {
  const cache = memoryCache();
  const origin = originFactory(() => Response.json({ jsonrpc: "2.0" }));
  const res = await run(new Request(BASE + "/api/paymaster", { method: "POST", body: "{}" }), origin, cache);
  assert.equal(status(res), "BYPASS");
  assert.equal(cache.store.size, 0);
});

test("HEAD requests can hit but never store", async () => {
  const cache = memoryCache();
  const origin = originFactory(() => html("body"));
  const head1 = await run(new Request(BASE + "/", { method: "HEAD" }), origin, cache);
  assert.equal(status(head1), "MISS");
  assert.equal(cache.store.size, 0);
  await run(new Request(BASE + "/"), origin, cache);
  const head2 = await run(new Request(BASE + "/", { method: "HEAD" }), origin, cache);
  assert.equal(status(head2), "HIT");
  assert.equal(await head2.text(), "");
});

test("cache read errors fall back to the origin response", async () => {
  const cache = {
    async match() {
      throw new Error("cache down");
    },
    async put() {},
  };
  const res = await run(new Request(BASE + "/"), originFactory(() => html("origin")), cache);
  assert.equal(status(res), "MISS");
  assert.equal(await res.text(), "origin");
});

test("cache write errors do not fail the response", async () => {
  const cache = {
    async match() {
      return undefined;
    },
    async put() {
      throw new Error("put failed");
    },
  };
  const res = await run(new Request(BASE + "/"), originFactory(() => html("origin")), cache);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), "origin");
});

test("cache writes run via ctx.waitUntil and do not block the response", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const cache = memoryCache();
  const slow = { match: cache.match.bind(cache), put: async (k, v) => { await gate; return cache.put(k, v); } };
  const c = ctx();
  const res = await withEdgeCache(new Request(BASE + "/"), c, originFactory(() => html()), slow);
  assert.equal(status(res), "MISS");
  assert.equal(c.pending.length, 1);
  assert.equal(cache.store.size, 0);
  release();
  await c.flush();
  assert.equal(cache.store.size, 1);
});

test("no caches.default (Node/dev/tests) passes through as BYPASS", async () => {
  const origin = originFactory(() => html("origin"));
  const res = await withEdgeCache(new Request(BASE + "/"), ctx(), origin, null);
  assert.equal(status(res), "BYPASS");
  assert.equal(await res.text(), "origin");
  assert.equal(edge.getDefaultEdgeCache({}), null);
});

test("trailing slash on an allowlisted page is treated the same", async () => {
  assert.ok(edge.matchEdgeCacheRule(new URL(BASE + "/pricing/")));
  assert.equal(edge.matchEdgeCacheRule(new URL(BASE + "/pricing/extra")), null);
});

test("cached GET routes that set s-maxage also set an explicit short max-age", () => {
  assert.match(src("lib/edge-cache.ts"), /public, max-age=0, must-revalidate, s-maxage=\$\{ttl\}/);
  assert.match(src("app/api/leaderboard/route.ts"), /public, max-age=0, must-revalidate, s-maxage=120/);
  assert.match(src("app/api/stellar-wallet/route.ts"), /public, max-age=0, must-revalidate, s-maxage=30/);
  assert.match(src("app/api/tron-wallet/route.ts"), /public, max-age=0, must-revalidate, s-maxage=30/);
  assert.match(src("app/api/tron-dex-quote/route.ts"), /public, max-age=0, must-revalidate, s-maxage=10/);
  assert.doesNotMatch(src("app/api/leaderboard/route.ts"), /"public, max-age=60, s-maxage=120/);
});

test("wiring: custom worker wraps OpenNext and wrangler points at it", () => {
  const worker = src("custom-worker.ts");
  assert.match(worker, /from "\.\/\.open-next\/worker\.js"/);
  assert.match(worker, /withEdgeCache/);
  assert.match(src("wrangler.jsonc"), /"main":\s*"custom-worker\.ts"/);
  assert.match(src("open-next.config.ts"), /static-assets-incremental-cache/);
});

/**
 * Allowlist-only Cloudflare edge cache (caches.default) for public Alpha Mirror pages and
 * public read APIs.
 *
 * Used by the thin Worker wrapper in custom-worker.ts, which sits in front of the OpenNext
 * handler. Everything not explicitly allowlisted, and every request that could be
 * personalized, authenticated, or an App Router (RSC) navigation, goes straight to the origin.
 *
 * Safety rules:
 * - Only GET and HEAD.
 * - Explicit path allowlist with a fixed edge TTL per path.
 * - Bypass when an Authorization header, the am_session cookie, any RSC / router header, an
 *   _rsc query parameter, a Range header, or a client no-cache / no-store directive is present.
 * - Never store non-200 responses, responses with Set-Cookie, or responses whose
 *   Cache-Control contains private, no-store, or no-cache.
 * - Stored copies get Cache-Control "public, max-age=0, must-revalidate, s-maxage=<ttl>".
 *   The Cache API decides freshness from s-maxage (static pages ship s-maxage=31536000 from
 *   Next). An explicit max-age=0 is required so Cloudflare does not fill in its 4-hour
 *   Browser Cache TTL (max-age=14400) when only s-maxage is present.
 * - Every eligible or bypassed response carries "x-am-edge-cache: HIT | MISS | BYPASS".
 * - Cache errors never fail a request; the origin response is returned instead.
 * - No-op (pass-through) when caches.default is unavailable (Node, dev, tests).
 */

export const EDGE_CACHE_HEADER = "x-am-edge-cache";
export const SESSION_COOKIE_NAME = "am_session";

export type EdgeCacheRule = {
  /** Edge freshness in seconds (written as s-maxage on the stored copy). */
  ttl: number;
  kind: "html" | "api";
};

/** Public HTML pages. /dashboard, /wallet/*, /copy/* and /ops are intentionally not listed. */
export const HTML_PAGE_TTL_SECONDS = 30;
/** /api/leaderboard: keyed on the full URL, so window, chain and include are separate entries. */
export const LEADERBOARD_API_TTL_SECONDS = 30;
export const PUBLIC_CONFIG_API_TTL_SECONDS = 60;

export const EDGE_CACHE_ALLOWLIST: Readonly<Record<string, EdgeCacheRule>> = Object.freeze({
  "/": { ttl: HTML_PAGE_TTL_SECONDS, kind: "html" },
  "/leaderboard": { ttl: HTML_PAGE_TTL_SECONDS, kind: "html" },
  "/pricing": { ttl: HTML_PAGE_TTL_SECONDS, kind: "html" },
  "/support": { ttl: HTML_PAGE_TTL_SECONDS, kind: "html" },
  "/privacy": { ttl: HTML_PAGE_TTL_SECONDS, kind: "html" },
  "/terms": { ttl: HTML_PAGE_TTL_SECONDS, kind: "html" },
  // Listed for completeness, but /status sends "private, no-cache, no-store", so the response
  // rule below keeps it uncached and the status page always stays fresh.
  "/status": { ttl: HTML_PAGE_TTL_SECONDS, kind: "html" },
  "/api/leaderboard": { ttl: LEADERBOARD_API_TTL_SECONDS, kind: "api" },
  "/api/support-config": { ttl: PUBLIC_CONFIG_API_TTL_SECONDS, kind: "api" },
  // /api/paymaster GET is the public capability probe ({ enabled, chains }); its GET response
  // is sent as public so the edge may keep it briefly. POST (sponsorship) is never cached.
  "/api/paymaster": { ttl: PUBLIC_CONFIG_API_TTL_SECONDS, kind: "api" },
  // /api/og is deliberately NOT listed: it already caches itself via lib/og-cache.ts.
  // /api/status is deliberately NOT listed: ops/maintenance status should stay fresh.
});

const RSC_HEADERS = [
  "rsc",
  "next-router-state-tree",
  "next-router-prefetch",
  "next-router-segment-prefetch",
  "next-url",
  "next-action",
];

export type EdgeCacheLike = {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
};

export type WaitUntilContext = { waitUntil(promise: Promise<unknown>): void };

export type EdgeCacheStatus = "HIT" | "MISS" | "BYPASS";

/** Returns caches.default on Cloudflare Workers, otherwise null. */
export function getDefaultEdgeCache(scope: unknown = globalThis): EdgeCacheLike | null {
  try {
    const cache = (scope as { caches?: { default?: EdgeCacheLike } } | null | undefined)?.caches?.default;
    if (cache && typeof cache.match === "function" && typeof cache.put === "function") return cache;
  } catch {
    // Some runtimes throw on accessing caches; treat as unavailable.
  }
  return null;
}

function normalizePath(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith("/")) return pathname.slice(0, -1);
  return pathname;
}

export function matchEdgeCacheRule(url: URL): EdgeCacheRule | null {
  const path = normalizePath(url.pathname);
  return Object.prototype.hasOwnProperty.call(EDGE_CACHE_ALLOWLIST, path) ? EDGE_CACHE_ALLOWLIST[path] : null;
}

function hasCookie(cookieHeader: string | null, name: string): boolean {
  if (!cookieHeader) return false;
  return cookieHeader.split(";").some((part) => part.trim().startsWith(name + "="));
}

function hasNoCacheDirective(value: string | null): boolean {
  return !!value && /(?:^|,)\s*(?:no-cache|no-store|max-age\s*=\s*0)\b/i.test(value);
}

export type BypassDecision = { cacheable: false; reason: string } | { cacheable: true; rule: EdgeCacheRule };

/** Decides from the request alone whether the edge cache may be consulted. */
export function evaluateEdgeCacheRequest(request: Request): BypassDecision {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return { cacheable: false, reason: "method" };

  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return { cacheable: false, reason: "url" };
  }

  const rule = matchEdgeCacheRule(url);
  if (!rule) return { cacheable: false, reason: "not-allowlisted" };

  const h = request.headers;
  if (h.has("authorization")) return { cacheable: false, reason: "authorization" };
  if (hasCookie(h.get("cookie"), SESSION_COOKIE_NAME)) return { cacheable: false, reason: "session-cookie" };
  for (const name of RSC_HEADERS) {
    if (h.has(name)) return { cacheable: false, reason: "rsc" };
  }
  if (url.searchParams.has("_rsc")) return { cacheable: false, reason: "rsc" };
  if ((h.get("accept") ?? "").toLowerCase().includes("text/x-component")) return { cacheable: false, reason: "rsc" };
  if (h.has("range")) return { cacheable: false, reason: "range" };
  if (hasNoCacheDirective(h.get("cache-control")) || /(?:^|,)\s*no-cache\b/i.test(h.get("pragma") ?? "")) {
    return { cacheable: false, reason: "request-no-cache" };
  }
  // /api/leaderboard?refresh=1 asks the origin to bypass its KV cache; honor that at the edge too.
  if (rule.kind === "api" && url.searchParams.get("refresh") === "1") {
    return { cacheable: false, reason: "refresh" };
  }
  return { cacheable: true, rule };
}

/** Whether an origin response may be stored. */
export function isEdgeCacheableResponse(response: Response): boolean {
  if (response.status !== 200) return false;
  if (response.headers.has("set-cookie")) return false;
  const cc = response.headers.get("cache-control") ?? "";
  if (/(?:^|,)\s*(?:private|no-store|no-cache)\b/i.test(cc)) return false;
  if (response.headers.has("content-range")) return false;
  return true;
}

/** Browser + edge Cache-Control for a stored/served allowlisted response. */
export function edgeCacheControl(ttl: number): string {
  return `public, max-age=0, must-revalidate, s-maxage=${ttl}`;
}

/** Cache key: the full URL (path + query string), always as GET, namespaced by a version tag. */
export function edgeCacheKey(request: Request): Request {
  const url = new URL(request.url);
  url.hash = "";
  url.searchParams.set("__am_edge", "v1");
  return new Request(url.toString(), { method: "GET" });
}

function withStatus(
  response: Response,
  status: EdgeCacheStatus,
  headOnly: boolean,
  cacheControl?: string,
): Response {
  const headers = new Headers(response.headers);
  headers.set(EDGE_CACHE_HEADER, status);
  if (cacheControl) headers.set("Cache-Control", cacheControl);
  const body = headOnly ? null : response.body;
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

function schedule(ctx: WaitUntilContext | null | undefined, promise: Promise<unknown>): void {
  try {
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(promise);
      return;
    }
  } catch {
    // fall through
  }
  // No ctx: let the write finish in the background; errors are already swallowed.
  void promise;
}

/**
 * Serves an allowlisted public request from caches.default when possible, otherwise calls
 * the origin handler and stores cacheable 200 responses in the background.
 */
export async function withEdgeCache(
  request: Request,
  ctx: WaitUntilContext | null | undefined,
  origin: (request: Request) => Promise<Response>,
  cache: EdgeCacheLike | null = getDefaultEdgeCache(),
): Promise<Response> {
  const isHead = request.method.toUpperCase() === "HEAD";
  const decision = evaluateEdgeCacheRequest(request);

  if (!decision.cacheable) {
    const response = await origin(request);
    // Only tag requests whose path is allowlisted, so unrelated responses stay untouched.
    let allowlistedPath = false;
    try {
      allowlistedPath = matchEdgeCacheRule(new URL(request.url)) !== null;
    } catch {
      allowlistedPath = false;
    }
    return allowlistedPath ? withStatus(response, "BYPASS", false) : response;
  }

  if (!cache) {
    const response = await origin(request);
    return withStatus(response, "BYPASS", false);
  }

  const key = edgeCacheKey(request);

  try {
    const hit = await cache.match(key);
    if (hit) {
      if (isEdgeCacheableResponse(hit)) {
        // Rewrite Cache-Control on HIT so previously stored copies without max-age cannot
        // pick up Cloudflare's default 4-hour browser TTL.
        return withStatus(hit, "HIT", isHead, edgeCacheControl(decision.rule.ttl));
      }
      // Defensive: never serve a stored entry that would not be storable today.
    }
  } catch {
    // Cache read failed: fall through to the origin.
  }

  const response = await origin(request);

  // HEAD responses have no body, so they are served but never stored.
  if (!isHead && isEdgeCacheableResponse(response)) {
    try {
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", edgeCacheControl(decision.rule.ttl));
      headers.delete(EDGE_CACHE_HEADER);
      const stored = new Response(response.clone().body, { status: 200, headers });
      schedule(ctx, cache.put(key, stored).catch(() => undefined));
    } catch {
      // Storing must never fail the response.
    }
  }

  const cacheControl = isEdgeCacheableResponse(response) ? edgeCacheControl(decision.rule.ttl) : undefined;
  return withStatus(response, "MISS", false, cacheControl);
}

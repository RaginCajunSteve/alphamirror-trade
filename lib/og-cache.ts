/**
 * Cloudflare Cache API helpers for /api/og.
 *
 * OG cards are deterministic PNGs derived only from validated query parameters
 * (type, chain, and a shareable address), so they are safe to cache at the edge.
 * The key is built from the normalized card spec, so junk or duplicate query
 * parameters collapse onto the same entry and cannot bloat the cache.
 */
import type { OgCardSpec } from "./og-card";

export const OG_EDGE_CACHE_CONTROL = "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800";
const OG_CACHE_VERSION = "v1";

type EdgeCache = {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
};

/** Returns caches.default when running on Cloudflare Workers, otherwise null (Node, tests, dev). */
export function getEdgeCache(scope: unknown = globalThis): EdgeCache | null {
  try {
    const storage = (scope as { caches?: { default?: EdgeCache } } | null | undefined)?.caches;
    const cache = storage?.default;
    if (cache && typeof cache.match === "function" && typeof cache.put === "function") return cache;
  } catch {
    // Accessing caches can throw in some runtimes; treat as unavailable.
  }
  return null;
}

/** Canonical cache key derived from the validated card spec (not the raw query string). */
export function ogCacheKeyUrl(spec: OgCardSpec, origin = "https://alphamirror.trade"): string {
  const params = new URLSearchParams();
  params.set("v", OG_CACHE_VERSION);
  params.set("type", spec.type);
  params.set("eyebrow", spec.eyebrow);
  params.set("headline", spec.headline);
  params.set("subline", spec.subline);
  params.set("badge", spec.badge ?? "");
  params.set("mono", spec.mono ? "1" : "0");
  return origin + "/api/og?" + params.toString();
}

export async function matchOgCache(cache: EdgeCache | null, keyUrl: string): Promise<Response | null> {
  if (!cache) return null;
  try {
    const hit = await cache.match(new Request(keyUrl, { method: "GET" }));
    if (!hit) return null;
    const headers = new Headers(hit.headers);
    headers.set("X-OG-Cache", "HIT");
    return new Response(hit.body, { status: hit.status, headers });
  } catch {
    return null;
  }
}

export async function putOgCache(cache: EdgeCache | null, keyUrl: string, response: Response): Promise<void> {
  if (!cache || response.status !== 200) return;
  try {
    const headers = new Headers(response.headers);
    // Cache API entries expire based on this header; keep the shared-cache lifetime.
    headers.set("Cache-Control", "public, s-maxage=86400");
    headers.delete("Set-Cookie");
    await cache.put(new Request(keyUrl, { method: "GET" }), new Response(response.body, { status: 200, headers }));
  } catch {
    // Cache writes must never fail the image response.
  }
}

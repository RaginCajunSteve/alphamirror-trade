import { buildOgCardSpec, renderOgCard } from "@/lib/og-card";
import { getEdgeCache, matchOgCache, ogCacheKeyUrl, putOgCache } from "@/lib/og-cache";
import { getDataContext } from "@/lib/data-adapter";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const spec = buildOgCardSpec(searchParams);

  // Edge cache (Cloudflare Cache API). No-ops when caches.default is unavailable.
  const cache = getEdgeCache();
  const keyUrl = ogCacheKeyUrl(spec);
  const cached = await matchOgCache(cache, keyUrl);
  if (cached) return cached;

  const image = renderOgCard(spec);
  const headers = new Headers(image.headers);
  headers.set("Content-Type", "image/png");
  headers.set("Cache-Control", "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800");
  headers.set("X-Content-Type-Options", "nosniff");
  if (cache) headers.set("X-OG-Cache", "MISS");
  const response = new Response(image.body, { status: 200, headers });

  if (cache) {
    const store = putOgCache(cache, keyUrl, response.clone());
    const ctx = await getDataContext().catch(() => ({ waitUntil: undefined }));
    if (ctx.waitUntil) ctx.waitUntil(store);
    else await store;
  }
  return response;
}

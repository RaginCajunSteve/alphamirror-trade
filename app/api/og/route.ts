import { buildOgCardSpec, renderOgCard } from "@/lib/og-card";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const image = renderOgCard(buildOgCardSpec(searchParams));
  const headers = new Headers(image.headers);
  headers.set("Content-Type", "image/png");
  headers.set("Cache-Control", "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(image.body, { status: 200, headers });
}

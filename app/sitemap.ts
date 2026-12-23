import type { MetadataRoute } from "next";

const BASE = "https://alphamirror.trade";

export default function sitemap(): MetadataRoute.Sitemap {
  const pages: Array<[string, MetadataRoute.Sitemap[number]["changeFrequency"], number]> = [
    ["/", "daily", 1],
    ["/leaderboard", "daily", 0.9],
    ["/how-it-works", "monthly", 0.7],
    ["/pricing", "monthly", 0.7],
    ["/support", "monthly", 0.5],
    ["/status", "daily", 0.3],
    ["/dashboard", "weekly", 0.4],
    ["/terms", "monthly", 0.3],
    ["/privacy", "monthly", 0.3],
    ["/risk", "monthly", 0.3],
    ["/refund", "monthly", 0.3],
  ];
  return pages.map(([path, changeFrequency, priority]) => ({
    url: `${BASE}${path === "/" ? "/" : path}`,
    changeFrequency,
    priority,
  }));
}

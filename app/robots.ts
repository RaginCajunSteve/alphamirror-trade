import type { MetadataRoute } from "next";

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/" },
    sitemap: "https://alphamirror.trade/sitemap.xml",
    host: "https://alphamirror.trade",
  };
}

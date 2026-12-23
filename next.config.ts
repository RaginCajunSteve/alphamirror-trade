import { readFileSync } from "node:fs";
import type { NextConfig } from "next";

/**
 * Wrangler `vars` are runtime bindings on the Cloudflare Worker. They are not
 * present when `next build` runs in CI, and Next.js only inlines a
 * NEXT_PUBLIC_* read into the browser bundle when that variable is defined at
 * build time. Without this, client components read an empty browser
 * `process.env` and every mirror router shows as "pending".
 *
 * Load the public (NEXT_PUBLIC_*) vars from wrangler.jsonc at build time so the
 * client bundle gets the same values the Worker has at runtime. An explicitly
 * set process.env value still wins.
 */
function publicVarsFromWrangler(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const parsed = JSON.parse(readFileSync("wrangler.jsonc", "utf8")) as {
      vars?: Record<string, unknown>;
    };
    for (const [key, value] of Object.entries(parsed.vars ?? {})) {
      if (!key.startsWith("NEXT_PUBLIC_") || typeof value !== "string") continue;
      if (process.env[key] === undefined) out[key] = value;
    }
  } catch {
    // wrangler.jsonc unreadable: fall back to process.env only.
  }
  return out;
}

const isStaticExport = process.env.BUILD_STATIC === "true" || process.env.NEXT_PUBLIC_STATIC_EXPORT === "true";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  env: publicVarsFromWrangler(),
  ...(isStaticExport
    ? {
        // Static export mode for GitHub Pages
        output: "export",
        images: { unoptimized: true },
        trailingSlash: true,
      }
    : {}),
  // When not in static export, OpenNext / CF deploy handles it (see deploy-cf.mjs)
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "Content-Security-Policy",
            value:
              "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://challenges.cloudflare.com https://static.cloudflareinsights.com https://js.stripe.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; img-src 'self' data: blob: https:; font-src 'self' data: https://fonts.gstatic.com; connect-src 'self' https: wss: blob:; frame-src 'self' https://challenges.cloudflare.com https://js.stripe.com https://hooks.stripe.com https://checkout.stripe.com https://verify.walletconnect.com https://verify.walletconnect.org https://secure.walletconnect.com https://secure.walletconnect.org https://*.walletconnect.com https://*.walletconnect.org https://*.reown.com https://*.web3modal.org; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self' https://checkout.stripe.com; frame-ancestors 'none'",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "Referrer-Policy",
            value: "strict-origin-when-cross-origin",
          },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
        ],
      },
    ];
  },
};

export default nextConfig;

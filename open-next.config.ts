import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import staticAssetsIncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/static-assets-incremental-cache";

// Serve prerendered pages/routes from the build-time cache bundled into Workers static assets
// (read-only; this app has no ISR revalidation). Populated by `opennextjs-cloudflare deploy`,
// `upload`, or `preview`, or manually with `opennextjs-cloudflare populateCache local`.
export default defineCloudflareConfig({
  incrementalCache: staticAssetsIncrementalCache,
});

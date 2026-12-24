import assert from "node:assert/strict";
import test from "node:test";
import {
  changedFilesTriggerDeploy,
  collectBackgroundWorkerCoverage,
  pathTriggersBackgroundDeploy,
} from "../scripts/detect-background-worker-changes.mjs";

const coverage = collectBackgroundWorkerCoverage();

test("covers workers/, shared keeper imports, and worker configs", () => {
  assert.ok(coverage.prefixes.includes("workers/"));
  assert.ok(coverage.sharedFiles.includes("lib/mirror-queue-dedupe.mjs"));
  assert.ok(coverage.sharedFiles.includes("lib/subscription-status.ts"));
  assert.ok(coverage.sharedFiles.includes("lib/indexer/shared/failover-state.mjs"));
  assert.ok(coverage.sharedFiles.includes("lib/support-faq.ts"));
  assert.ok(coverage.sharedFiles.includes("lib/xrpl-support-knowledge.ts"));
  assert.ok(coverage.files.includes("wrangler.keeper.jsonc"));
  assert.ok(coverage.files.includes("scripts/deploy-support.mjs"));
});

test("directory prefix workers/ matches nested worker files", () => {
  assert.equal(pathTriggersBackgroundDeploy("workers/pipeline-cron.mjs", coverage), true);
  assert.equal(pathTriggersBackgroundDeploy("workers/keeper-lock.mjs", coverage), true);
  assert.equal(pathTriggersBackgroundDeploy("workers/indexer/alchemy-tokentx.mjs", coverage), true);
});

test("shared worker imports and configs trigger a background deploy", () => {
  assert.equal(pathTriggersBackgroundDeploy("lib/mirror-queue-dedupe.mjs", coverage), true);
  assert.equal(pathTriggersBackgroundDeploy("lib/indexer/shared/rpc-endpoints.mjs", coverage), true);
  assert.equal(pathTriggersBackgroundDeploy("wrangler.support.jsonc", coverage), true);
  assert.equal(pathTriggersBackgroundDeploy("package-lock.json", coverage), true);
});

test("unrelated app files do not trigger a background deploy", () => {
  assert.equal(pathTriggersBackgroundDeploy("app/page.tsx", coverage), false);
  assert.equal(pathTriggersBackgroundDeploy("README.md", coverage), false);
  assert.equal(pathTriggersBackgroundDeploy("wrangler.jsonc", coverage), false);
});

test("nested worker paths and shared imports trigger a deploy", () => {
  const { shouldDeploy, matched } = changedFilesTriggerDeploy(
    ["workers/pipeline-cron.mjs", "lib/mirror-queue-dedupe.mjs", "docs/notes.md"],
    coverage,
  );
  assert.equal(shouldDeploy, true);
  assert.deepEqual(matched, ["workers/pipeline-cron.mjs", "lib/mirror-queue-dedupe.mjs"]);
});

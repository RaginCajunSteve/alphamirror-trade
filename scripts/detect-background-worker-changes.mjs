#!/usr/bin/env node
/**
 * Decide whether a push should redeploy background Cloudflare Workers.
 *
 * GitHub's `contains(github.event.head_commit.modified, 'workers/')` never matches
 * because `modified` is an array of full file paths. This script diffs the real
 * changed files and matches `workers/`, shared modules imported by those workers,
 * worker Wrangler configs, and the deploy helper scripts those workers use.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, appendFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_EXTS = new Set([".mjs", ".js", ".ts", ".tsx"]);
const RESOLVE_EXTS = [".mjs", ".js", ".ts", ".tsx", ".json", ".jsonc"];
const IMPORT_SPEC_RE = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

const WORKER_CONFIGS = [
  "wrangler.keeper.jsonc",
  "wrangler.indexer.jsonc",
  "wrangler.support.jsonc",
  "wrangler.support-jobs.jsonc",
  "wrangler.inbox-email.jsonc",
  "wrangler.billing-email.jsonc",
  "wrangler.ops-loop.jsonc",
];

const DEPLOY_SCRIPTS = [
  "scripts/deploy-support.mjs",
  "scripts/push-indexer-secrets.mjs",
  "scripts/push-ops-secret.mjs",
  "scripts/push-keeper-secrets.mjs",
];

const ZERO_SHA = /^0+$/;

function walkFiles(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "target") continue;
      walkFiles(full, acc);
    } else if (entry.isFile()) {
      acc.push(full);
    }
  }
  return acc;
}

function toRepoPath(absPath) {
  return path.relative(ROOT, absPath).split(path.sep).join("/");
}

function resolveImport(fromFile, spec) {
  if (!spec.startsWith(".") && !spec.startsWith("/")) return null;
  const base = spec.startsWith("/")
    ? path.join(ROOT, spec.slice(1))
    : path.resolve(path.dirname(fromFile), spec);
  const candidates = [base];
  if (!RESOLVE_EXTS.some((ext) => base.endsWith(ext))) {
    for (const ext of RESOLVE_EXTS) candidates.push(base + ext);
    for (const ext of RESOLVE_EXTS) candidates.push(path.join(base, `index${ext}`));
  }
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile() && candidate.startsWith(ROOT)) return candidate;
    } catch {
      // missing candidate
    }
  }
  return null;
}

export function collectBackgroundWorkerCoverage(root = ROOT) {
  const seeds = walkFiles(path.join(root, "workers")).filter((file) => {
    const ext = path.extname(file);
    return SOURCE_EXTS.has(ext) || ext === ".json" || ext === ".jsonc";
  });

  const seen = new Set();
  const queue = [...seeds];
  const sharedFiles = new Set();

  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const rel = toRepoPath(file);
    if (!rel.startsWith("workers/")) sharedFiles.add(rel);
    if (!SOURCE_EXTS.has(path.extname(file))) continue;
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(IMPORT_SPEC_RE)) {
      const resolved = resolveImport(file, match[1]);
      if (resolved && !seen.has(resolved)) queue.push(resolved);
    }
  }

  const extraFiles = new Set([
    ...WORKER_CONFIGS,
    ...DEPLOY_SCRIPTS,
    "package.json",
    "package-lock.json",
    "workers/lowest-cost/wrangler.lowest-cost.jsonc",
  ]);

  for (const file of walkFiles(path.join(root, "workers"))) {
    const rel = toRepoPath(file);
    if (path.basename(file).startsWith("wrangler")) extraFiles.add(rel);
  }

  return {
    prefixes: ["workers/", "lib/indexer/shared/"],
    files: [...new Set([...sharedFiles, ...extraFiles])].sort(),
    sharedFiles: [...sharedFiles].sort(),
  };
}

export function pathTriggersBackgroundDeploy(filePath, coverage = collectBackgroundWorkerCoverage()) {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (coverage.prefixes.some((prefix) => normalized === prefix.slice(0, -1) || normalized.startsWith(prefix))) {
    return true;
  }
  if (coverage.files.includes(normalized)) return true;
  if (/^wrangler\.[^/]+\.(jsonc|toml|json)$/.test(normalized)) return true;
  return false;
}

export function changedFilesTriggerDeploy(changedFiles, coverage = collectBackgroundWorkerCoverage()) {
  const matched = changedFiles.filter((file) => pathTriggersBackgroundDeploy(file, coverage));
  return { shouldDeploy: matched.length > 0, matched };
}

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

function ensureCommit(sha) {
  try {
    git(["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    try {
      git(["fetch", "--no-tags", "--depth=1", "origin", sha]);
      git(["cat-file", "-e", `${sha}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  }
}

export function listChangedFiles(base, head) {
  if (!base || ZERO_SHA.test(base) || !ensureCommit(base) || !ensureCommit(head)) {
    return { unknownRange: true, files: [] };
  }
  const out = git(["diff", "--name-only", base, head]);
  return { unknownRange: false, files: out ? out.split("\n").filter(Boolean) : [] };
}

function parseArgs(argv) {
  const args = { list: false, base: process.env.BEFORE_SHA || process.env.BASE_SHA || "", head: process.env.AFTER_SHA || process.env.HEAD_SHA || "HEAD" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--list") args.list = true;
    else if (arg === "--base") args.base = argv[++i] ?? "";
    else if (arg === "--head") args.head = argv[++i] ?? "";
  }
  return args;
}

function writeOutput(shouldDeploy, matched, reason) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  appendFileSync(outputPath, `should_deploy=${shouldDeploy ? "true" : "false"}\n`);
  appendFileSync(outputPath, `reason=${reason}\n`);
  appendFileSync(outputPath, `matched_count=${matched.length}\n`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const coverage = collectBackgroundWorkerCoverage();

  if (args.list) {
    console.log("Background worker deploy prefixes:");
    for (const prefix of coverage.prefixes) console.log(`  ${prefix}`);
    console.log("Shared files imported by workers:");
    for (const file of coverage.sharedFiles) console.log(`  ${file}`);
    console.log("Worker configs, deploy scripts, and lockfiles:");
    for (const file of coverage.files.filter((file) => !coverage.sharedFiles.includes(file))) {
      console.log(`  ${file}`);
    }
    return;
  }

  const { unknownRange, files } = listChangedFiles(args.base, args.head);
  if (unknownRange) {
    console.log("Could not resolve the changed-file range; treating background workers as changed.");
    writeOutput(true, [], "unknown-range");
    return;
  }

  const { shouldDeploy, matched } = changedFilesTriggerDeploy(files, coverage);
  console.log(`Compared ${args.base}..${args.head} (${files.length} changed files).`);
  if (matched.length) {
    console.log("Background worker deploy triggered by:");
    for (const file of matched) console.log(`  ${file}`);
  } else {
    console.log("No background worker paths changed.");
  }
  writeOutput(shouldDeploy, matched, shouldDeploy ? "matched-paths" : "no-match");
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();

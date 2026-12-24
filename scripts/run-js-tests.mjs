#!/usr/bin/env node
/**
 * Discover and run every tests/*.test.mjs file, plus the lowest-cost worker suites.
 * Files that import node:test use Node's test runner; script-style files run directly.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testsDir = path.join(ROOT, "tests");

function listTestFiles() {
  const discovered = readdirSync(testsDir)
    .filter((name) => name.endsWith(".test.mjs"))
    .sort()
    .map((name) => path.join("tests", name));
  const lowestCost = [
    "workers/lowest-cost/test.mjs",
    "workers/lowest-cost/test-bsc.mjs",
    "workers/lowest-cost/test-solana-e2e.mjs",
  ];
  return [...discovered, ...lowestCost];
}

function usesNodeTest(relPath) {
  const text = readFileSync(path.join(ROOT, relPath), "utf8");
  return /(?:from|import)\s+['"]node:test['"]/.test(text);
}

function runFile(relPath) {
  const args = ["--experimental-strip-types"];
  if (usesNodeTest(relPath)) args.push("--test");
  args.push(relPath);
  console.log(`\n== ${relPath}`);
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  return result.status === 0;
}

const files = listTestFiles();
if (files.filter((file) => file.startsWith("tests/")).length === 0) {
  console.error("No tests/*.test.mjs files found.");
  process.exit(1);
}

console.log(`Discovered ${files.filter((file) => file.startsWith("tests/")).length} tests/*.test.mjs files.`);

const failed = [];
for (const file of files) {
  if (!runFile(file)) failed.push(file);
}

if (failed.length) {
  console.error(`\n${failed.length} test file(s) failed:`);
  for (const file of failed) console.error(`  ${file}`);
  process.exit(1);
}

console.log(`\nAll ${files.length} JS test files passed.`);

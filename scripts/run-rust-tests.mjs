#!/usr/bin/env node
/**
 * Run `cargo test` for every crate under watchers/.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const watchersDir = path.join(ROOT, "watchers");

function findManifests(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "target") continue;
      findManifests(full, acc);
    } else if (entry.isFile() && entry.name === "Cargo.toml") {
      acc.push(full);
    }
  }
  return acc;
}

if (!statSync(watchersDir, { throwIfNoEntry: false })?.isDirectory()) {
  console.error("watchers/ directory is missing.");
  process.exit(1);
}

const manifests = findManifests(watchersDir).sort();
if (manifests.length === 0) {
  console.error("No Cargo.toml crates found under watchers/.");
  process.exit(1);
}

for (const manifest of manifests) {
  const rel = path.relative(ROOT, manifest);
  console.log(`\n== cargo test --manifest-path ${rel}`);
  const result = spawnSync("cargo", ["test", "--manifest-path", manifest], {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

console.log(`\nAll ${manifests.length} Rust crate test suite(s) passed.`);

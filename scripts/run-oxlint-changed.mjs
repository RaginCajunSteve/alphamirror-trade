#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

const JS_TS_EXT = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/;

function getChangedFiles() {
  const before = process.env.BEFORE_SHA;
  const after = process.env.AFTER_SHA;
  let args;
  if (before && after && !/^0+$/.test(before)) {
    args = ["diff", "--name-only", "--diff-filter=ACMR", `${before}..${after}`];
  } else {
    args = ["diff", "--name-only", "--diff-filter=ACMR", "HEAD~1..HEAD"];
  }
  try {
    const out = execFileSync("git", args, { encoding: "utf8" });
    return out
      .split("\n")
      .map((s) => s.trim())
      .filter((f) => f && JS_TS_EXT.test(f) && existsSync(f) && !f.startsWith(".agents/"));
  } catch {
    return [];
  }
}

const changed = getChangedFiles();
if (changed.length === 0) {
  console.log("oxlint: no changed JS/TS files in range; running warn-only smoke check on scripts/");
  execFileSync("npx", ["--yes", "oxlint@1.99.0", "--config", ".oxlintrc.json", "scripts/run-oxlint-changed.mjs"], {
    stdio: "inherit",
  });
  process.exit(0);
}

console.log(`oxlint: strict check on ${changed.length} changed JS/TS file(s):`);
for (const f of changed) console.log(`  - ${f}`);

execFileSync(
  "npx",
  ["--yes", "oxlint@1.99.0", "--config", ".oxlintrc.json", "--deny-warnings", ...changed],
  { stdio: "inherit" }
);

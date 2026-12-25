#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
for (const args of [
  ["fmt", "--check"],
  ["clippy", "--workspace", "--all-targets", "--", "-D", "warnings"],
  ["test", "--workspace"],
]) {
  console.log(`\n== cargo ${args.join(" ")}`);
  const result = spawnSync("cargo", args, { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

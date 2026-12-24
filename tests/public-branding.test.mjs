import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Patterns are assembled from fragments so this file never spells out the identifiers it bans.
const frag = (...parts) => new RegExp(parts.join(""), "i");
const BANNED = [
  frag("lightning ", "communications"),
  frag("lightning", "comms"),
  frag("jt", "sidkenu"),
  frag("xrpl", "17"),
];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCANNED_DIRS = ["app", "components", "lib"];
const SKIP_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf"]);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (!SKIP_EXT.has(path.extname(name).toLowerCase())) out.push(full);
  }
  return out;
}

test("public site source has no operating-company or personal identifiers", () => {
  const files = SCANNED_DIRS.flatMap((d) => walk(path.join(root, d)));
  assert.ok(files.length > 0, "expected to scan source files");
  const hits = [];
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const re of BANNED) {
      if (re.test(text)) hits.push(`${path.relative(root, file)} matches ${re}`);
    }
  }
  assert.deepEqual(hits, [], `banned identifiers found:\n${hits.join("\n")}`);
});

test("footer and legal pages credit Alpha Mirror only", () => {
  const footer = readFileSync(path.join(root, "components/Footer.tsx"), "utf8");
  assert.match(footer, /Alpha Mirror\.<\/p>/);
  assert.doesNotMatch(footer, /operated by/i);
  for (const page of ["app/privacy/page.tsx", "app/terms/page.tsx"]) {
    assert.doesNotMatch(readFileSync(path.join(root, page), "utf8"), /operated by Lightning/i, page);
  }
});

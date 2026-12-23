import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");

test("XRPL support knowledge covers non-custodial signing, trust lines, reserves and docs", async () => {
  const mod = await import("../lib/xrpl-support-knowledge.ts");
  const text = mod.xrplSupportFactsPlainText();
  for (const needle of ["non-custodial", "Crossmark", "GemWallet", "Xaman", "trust line", "1 XRP", "0.2 XRP", "https://xrpl.org/llms.txt", "Immediate-or-Cancel"]) {
    assert.ok(text.includes(needle), "missing " + needle);
  }
  assert.equal(mod.xrplSupportFaq.length, 2);
});

test("support prompts and FAQ include the XRPL facts", () => {
  const faq = read("lib/support-faq.ts");
  assert.match(faq, /\.\.\.xrplSupportFaq/);
  assert.match(faq, /xrplSupportFactsPlainText\(\)/);
  assert.match(read("workers/support-investigator.ts"), /xrplSupportFactsPlainText\(\)/);
  assert.match(read("workers/inbox-email.ts"), /xrplSupportFactsPlainText\(\)/);
});

test("repo ships official XRPL skills, AGENTS.md and llms.txt", () => {
  for (const s of ["xrpl-dev", "xrpl-payments", "xrpl-trading", "xrpl-agent-wallet"]) {
    assert.ok(existsSync(new URL(".agents/skills/" + s + "/SKILL.md", root)), s);
  }
  const agents = read("AGENTS.md");
  assert.match(agents, /https:\/\/mcp\.xrpledger\.ai/);
  assert.match(agents, /https:\/\/xrpl\.org\/mcp/);
  assert.match(agents, /https:\/\/xrpl\.org\/llms\.txt/);
  assert.match(read("public/llms.txt"), /https:\/\/xrpl\.org\/llms\.txt/);
});

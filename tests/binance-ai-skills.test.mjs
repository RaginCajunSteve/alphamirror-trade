import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");

const skills = [
  "academy-skill", "binance", "fiat", "onchain-pay", "p2p", "payment", "square-post",
  "binance-agentic-wallet", "binance-leaderboard", "binance-onchain-copy-trader", "binance-prediction-updown",
  "binance-sports-ai-analyzer", "binance-tokenized-securities-info", "binance-trading-signal", "binance-wallet-tracker",
  "crypto-market-rank", "meme-rush", "query-address-info", "query-token-audit", "query-token-info", "trading-signal",
];

test("repo ships the official Binance skills with a source note", () => {
  for (const s of skills) assert.ok(existsSync(new URL(`.agents/skills/${s}/SKILL.md`, root)), s);
  assert.match(read(".agents/skills/BINANCE-SKILLS-SOURCE.md"), /binance\/binance-skills-hub/);
});

test("AGENTS.md and llms.txt document the Binance MCP server and skills", () => {
  const agents = read("AGENTS.md");
  assert.match(agents, /https:\/\/api\.binance\.us/);
  assert.match(agents, /wss:\/\/stream\.binance\.us:9443/);
  assert.match(agents, /BINANCE_US_API_KEY/);
  assert.match(agents, /binance-skills-hub/);
  assert.match(agents, /explicit confirmation/);
  assert.match(read("public/llms.txt"), /binance-skills-hub/);
  assert.match(read("public/llms.txt"), /https:\/\/api\.binance\.us/);
  assert.ok(existsSync(new URL(".agents/skills/BINANCE-US.md", root)));
});

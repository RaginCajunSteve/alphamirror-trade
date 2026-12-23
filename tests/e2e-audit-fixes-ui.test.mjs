import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  BURN_ADDRESSES,
  isBurnAddress,
  stripBurnEliteStore,
  stripBurnRows,
} from "../lib/indexer/shared/burn-addresses.mjs";
import { mergeCandidates } from "../workers/indexer/discover.mjs";
import {
  BASE_EVENT_ONLY_ROUTER,
  baseMirrorRouterV2Address,
  baseRouterCapability,
  executionRouterAddress,
} from "../workers/execution-config.mjs";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const ZERO = "0x0000000000000000000000000000000000000000";
const DEAD = "0x000000000000000000000000000000000000dEaD";
const REAL = "0x1a3fb6eebee78003d0140ebd4b46fe0ebd22c45c";

test("burn detection covers zero, dead, and precompiles 0x1-0xf", () => {
  assert.ok(isBurnAddress(ZERO));
  assert.ok(isBurnAddress(DEAD));
  for (let i = 1; i <= 15; i++) {
    assert.ok(isBurnAddress("0x" + i.toString(16).padStart(40, "0")), `precompile ${i}`);
  }
  assert.equal(BURN_ADDRESSES.size, 17);
  assert.ok(!isBurnAddress("0x" + (16).toString(16).padStart(40, "0")));
  assert.ok(!isBurnAddress(REAL));
  assert.ok(!isBurnAddress("So11111111111111111111111111111111111111112"));
  assert.ok(!isBurnAddress(undefined));
});

test("stripBurnRows and stripBurnEliteStore remove burn rows everywhere", () => {
  const rows = [{ address: ZERO }, { address: REAL }, { address: DEAD }, { address: "0x" + "0".repeat(39) + "5" }];
  assert.deepEqual(stripBurnRows(rows), [{ address: REAL }]);
  const store = stripBurnEliteStore({
    scoredAt: "x",
    wallets: rows,
    byWindow: { "30d": rows, "90d": rows, "180d": [{ address: ZERO }] },
  });
  assert.deepEqual(store.wallets, [{ address: REAL }]);
  for (const w of ["30d", "90d", "180d"]) assert.ok(store.byWindow[w].every((r) => !isBurnAddress(r.address)));
});

test("mergeCandidates drops burn addresses, including cached ones", () => {
  const merged = mergeCandidates(
    [{ address: ZERO, chains: ["arbitrum", "scroll"] }, { address: REAL, chains: ["base"] }],
    [{ address: DEAD, chains: ["optimism"] }],
  );
  assert.deepEqual(merged.map((r) => r.address), [REAL]);
});

test("discovery modules reject burn addresses in isValidWallet", () => {
  for (const f of ["workers/indexer/discover.mjs", "workers/indexer/rpc-discover.mjs", "workers/indexer/alchemy-discover.mjs"]) {
    assert.match(src(f), /!isBurnAddress\(addr\)/, f);
  }
});

test("leaderboard indexer strips burn rows from candidates and elite", () => {
  const s = src("workers/leaderboard-indexer.mjs");
  assert.match(s, /stripBurnRows\(stripRetiredCandidates\(prevCandidates\)\)/);
  assert.match(s, /kvPut\(kv, KV_CANDIDATES, candidates\)/);
  assert.match(s, /wallets: stripBurnRows\(mergeNonEvmWallets\(union, previousElite\?\.wallets\)\)/);
  assert.ok(!/mergedWindows\[window\] = mergeNonEvmWallets/.test(s));
});

test("leaderboard API and wallet lookups filter burn addresses on read", () => {
  assert.match(src("app/api/leaderboard/route.ts"), /payload\.wallets\.filter\(\(w\) => !isBurnAddress\(w\.address\)\)/);
  assert.match(src("lib/indexer/leaderboard-cache.ts"), /stripBurnRows\(stripRetiredWallets/);
  assert.match(src("lib/indexer/leaderboard.ts"), /if \(isBurnAddress\(wallet\.address\)\) continue;/);
  assert.match(src("lib/indexer/storage.ts"), /if \(isBurnAddress\(lower\)\) return null;/);
});

test("Base legacy event-only router is not labelled base-swap", () => {
  const legacy = { NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS: BASE_EVENT_ONLY_ROUTER };
  assert.equal(baseRouterCapability(legacy), "event-only");
  assert.equal(executionRouterAddress("base", legacy), BASE_EVENT_ONLY_ROUTER);
  assert.equal(baseRouterCapability({ NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS: BASE_EVENT_ONLY_ROUTER.toUpperCase().replace("0X", "0x") }), "event-only");
  assert.equal(baseRouterCapability({}), "none");
  const v2 = { ...legacy, NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2: "0x2222222222222222222222222222222222222222" };
  assert.equal(baseRouterCapability(v2), "base-swap");
  assert.equal(executionRouterAddress("base", v2), v2.NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2);
  assert.equal(baseMirrorRouterV2Address({ NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2: BASE_EVENT_ONLY_ROUTER }), undefined);
  assert.equal(baseRouterCapability({ ...legacy, NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2: BASE_EVENT_ONLY_ROUTER }), "event-only");
});

test("site execution config only returns base-swap for a configured Base V2 router", async () => {
  const s = src("lib/execution-config.ts");
  assert.ok(!/if \(chainKey === "base" && getMirrorRouterAddressForChain\("base"\)\) return "base-swap";/.test(s));
  assert.match(s, /NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2: process\.env\s*\.NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2/);
  process.env.NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS = BASE_EVENT_ONLY_ROUTER;
  delete process.env.NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2;
  process.env.NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2 = "0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851";
  const mod = await import("../lib/execution-config.ts");
  assert.equal(mod.getMirrorRouterCapability("base"), "event-only");
  assert.equal(mod.getMirrorRouterCapability("optimism"), "swap-v2");
});

test("site copy reflects live Optimism, Base, and Arbitrum MirrorRouterV2", () => {
  const stale = [/future router deployment/, /until MirrorRouterV2 is deployed/, /until Optimism MirrorRouterV2 is deployed/,
    /Base uses its own swap-capable router/, /swap-capable MirrorRouter when that contract is configured/,
    /Base uses a swap-capable router when that contract is live/];
  const files = ["app/page.tsx", "app/how-it-works/page.tsx", "app/terms/page.tsx", "components/RiskDisclosureContent.tsx",
    "components/LiveMirrorGuide.tsx", "components/MirrorConfigForm.tsx"];
  for (const f of files) {
    const s = src(f);
    for (const re of stale) assert.ok(!re.test(s), `${f} still has stale copy ${re}`);
  }
  for (const f of ["app/page.tsx", "app/how-it-works/page.tsx", "app/terms/page.tsx", "components/RiskDisclosureContent.tsx"]) {
    assert.match(src(f), /On Optimism, Base, and Arbitrum/, `${f} names all three V2 chains`);
    assert.doesNotMatch(src(f), /record signals only|are event-only|until swap-capable routers are deployed/, `${f} still says Base/Arbitrum are event-only`);
  }
  // Setup form approves WETH and sets slippage on every chain wired to MirrorRouterV2.
  const form = src("components/MirrorConfigForm.tsx");
  assert.match(form, /arbitrum: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1"/);
  assert.match(form, /if \(v2SwapChain\) \{/);
  assert.match(src("components/LiveMirrorGuide.tsx"), /For <strong>client-signed swaps<\/strong> on Solana/);
  assert.doesNotMatch(src("components/LiveMirrorGuide.tsx"), /<strong><\/strong>/);
});

test("/status displays the same scoredAt as /api/leaderboard", () => {
  const s = src("lib/ops/status.ts");
  assert.match(s, /const scoredAt = meta\?\.scoredAt \?\? evmScored;/);
  assert.match(s, /indexerScoredAt: scoredAt,/);
  // Freshness still uses the conservative EVM timestamp.
  assert.match(s, /const ageMs = Date\.now\(\) - Date\.parse\(evmScored\);/);
});

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import test from "node:test";
import { detectAddressChain, isXrplAddress } from "../lib/validation.ts";
import { isBurnAddress } from "../lib/indexer/shared/burn-addresses.mjs";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const VALID_XRPL = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const INVALID_XRPL = "rZZZZZZZZZZZZZZZZZZZZZZZZZ";
const RANKED_LOWER = "0x0656cdf4539f412f542a8d8a029f7c6c5ce90d7b";
const RANKED_MIXED = "0x0656CDF4539f412f542a8d8a029f7c6c5ce90d7b";
const BURNS = [
  "0x0000000000000000000000000000000000000000",
  "0x000000000000000000000000000000000000dEaD",
  "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
];

test("#33 invalid XRPL checksum is rejected by the same validator wallet and copy pages use", () => {
  assert.equal(isXrplAddress(VALID_XRPL), true);
  assert.equal(isXrplAddress(INVALID_XRPL), false);
  assert.equal(detectAddressChain(VALID_XRPL), "xrpl");
  assert.equal(detectAddressChain(INVALID_XRPL), null);
  assert.equal(detectAddressChain(` ${INVALID_XRPL} `), null);

  const wallet = src("app/wallet/[address]/page.tsx");
  const copy = src("app/copy/[address]/page.tsx");
  assert.match(wallet, /if \(!detectAddressChain\(address\) \|\| isBurnAddress\(address\) \|\| address\.trim\(\)\.toLowerCase\(\) === "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"\) notFound\(\)/);
  assert.match(copy, /if \(!detectAddressChain\(address\) \|\| isUncopyableAddress\(address\)\) notFound\(\)/);
  assert.match(copy, /assertCopyableAddress\(address\)/);
});

test("#41 copy pages are force-dynamic and look up EVM addresses case-insensitively", () => {
  const copy = src("app/copy/[address]/page.tsx");
  const wallet = src("app/wallet/[address]/page.tsx");
  assert.match(copy, /export const dynamic = "force-dynamic"/);
  assert.doesNotMatch(copy, /generateStaticParams/);
  assert.match(wallet, /export const dynamic = "force-dynamic"/);
  assert.match(copy, /address\.toLowerCase\(\)/);
  assert.match(copy, /getWalletBasicFromIndexer\(resolvedAddress\)/);
  assert.match(copy, /findBinanceBscWallet\(resolvedAddress/);
  assert.match(src("lib/indexer/storage.ts"), /w\.address\.toLowerCase\(\) === lower/);
  assert.match(src("lib/indexer/leaderboard.ts"), /Build-time \/ RPC failures must not hide a discovered candidate/);
  assert.equal(RANKED_LOWER, RANKED_MIXED.toLowerCase());
});

test("#42 burn-address copy routes 404 before lookup and never treat sentinels as wallets", () => {
  for (const address of BURNS) {
    assert.equal(detectAddressChain(address), "evm", address);
  }
  assert.equal(isBurnAddress(BURNS[0]), true);
  assert.equal(isBurnAddress(BURNS[1]), true);
  const copy = src("app/copy/[address]/page.tsx");
  assert.match(copy, /export const dynamic = "force-dynamic"/);
  assert.doesNotMatch(copy, /generateStaticParams/);
  assert.match(copy, /isUncopyableAddress\(address\)/);
  assert.match(copy, /0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee/);
  assert.match(src("app/wallet/[address]/page.tsx"), /isBurnAddress\(address\)/);
  assert.match(src("lib/indexer/leaderboard.ts"), /if \(isBurnAddress\(address\)\) return undefined;/);
});

test("#43 homepage is force-dynamic and still renders live scoredAt when present", () => {
  const home = src("app/page.tsx");
  assert.match(home, /export const dynamic = "force-dynamic"/);
  assert.match(home, /const stats = await getSiteStats\(\)/);
  assert.match(home, /\{stats\.scoredAt && \(/);
  assert.match(home, /Leaderboard scores updated <LocalTimestamp iso=\{stats\.scoredAt\} \/>/);
  assert.doesNotMatch(home, /s-maxage=31536000/);
});

const rows = new Map();
globalThis.testEnv = {
  DATA_KV: {
    get: async (name) => structuredClone(rows.get(name) ?? null),
    put: async (name, data) => rows.set(name, JSON.parse(data)),
  },
};
registerHooks({
  resolve(name, context, next) {
    if (name === "@opennextjs/cloudflare") {
      return { shortCircuit: true, url: "data:text/javascript,export function getCloudflareContext(){return {env:globalThis.testEnv}}" };
    }
    if (name.startsWith("@/")) {
      const base = "../" + name.slice(2);
      const ext = /\.[mt]js$|\.tsx?$/.test(name) ? "" : ".ts";
      return next(new URL(base + ext, import.meta.url).href, context);
    }
    if (name.startsWith(".") && context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href)
        && !/\.[mt]js$|\.tsx?$/.test(name)) {
      return next(name + ".ts", context);
    }
    return next(name, context);
  },
});

function emptyScore(address, window) {
  return {
    wallet: address,
    window,
    roi: 0.2,
    maxDrawdown: 0.1,
    riskAdjRoi: 2,
    winRate: 0.8,
    avgWinnerGain: 0.1,
    percentile: 0.9,
    tradeCount: 12,
    volumeUsd: 10000,
  };
}

function eliteWallet(address) {
  return {
    address,
    chainsActive: ["base"],
    scores: {
      "30d": emptyScore(address, "30d"),
      "90d": emptyScore(address, "90d"),
      "180d": emptyScore(address, "180d"),
    },
    strategy: {
      wallet: address,
      archetype: "Ranked Base trader",
      holdAvgDays: 2,
      mcapPreference: "mid",
      chainWeights: { base: 1 },
      entryPatterns: [],
      confidenceScore: 0.8,
      riskScore: 4,
    },
    equityCurve: { "30d": [], "90d": [], "180d": [] },
  };
}

test("#41/#43 live KV stats and mixed-case elite lookup resolve at runtime", async () => {
  rows.clear();
  rows.set("leaderboard-meta.json", {
    scoredAt: "2026-12-24T19:30:18.000Z",
    walletsTracked: 115,
    eliteCount: 20,
    avgRiskAdjRoi: 1.42,
    source: "indexer-live",
  });
  rows.set("leaderboard-elite.json", {
    scoredAt: "2026-12-24T19:30:18.000Z",
    wallets: [eliteWallet(RANKED_MIXED)],
    byWindow: { "90d": [eliteWallet(RANKED_MIXED)] },
  });
  rows.set("mirrors.json", []);

  const { getSiteStats } = await import("../lib/indexer/meta.ts");
  const stats = await getSiteStats();
  assert.equal(stats.walletsTracked, 115);
  assert.equal(stats.eliteCount, 20);
  assert.equal(stats.avgRiskAdjRoi, 1.42);
  assert.equal(stats.scoredAt, "2026-12-24T19:30:18.000Z");
  assert.equal(stats.source, "indexer-live");

  const { getStoredEliteWallet } = await import("../lib/indexer/storage.ts");
  const lowerHit = await getStoredEliteWallet(RANKED_LOWER);
  const mixedHit = await getStoredEliteWallet(RANKED_MIXED);
  assert.equal(lowerHit?.address, RANKED_MIXED);
  assert.equal(mixedHit?.address, RANKED_MIXED);

  const { getWalletBasicFromIndexer } = await import("../lib/indexer/leaderboard.ts");
  const copyHit = await getWalletBasicFromIndexer(RANKED_LOWER);
  assert.equal(copyHit?.address, RANKED_MIXED);

  for (const address of BURNS.slice(0, 2)) {
    assert.equal(await getWalletBasicFromIndexer(address), undefined, address);
    assert.equal(await getStoredEliteWallet(address), null, address);
  }
});

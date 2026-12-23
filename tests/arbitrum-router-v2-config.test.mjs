import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";
import solc from "solc";
import {
  arbitrumMirrorRouterV2Address,
  arbitrumRouterCapability,
  executionRouterAddress,
} from "../workers/execution-config.mjs";

const LEGACY_ARBITRUM = "0xefe995d1f4ff06dc0cf08d1bcbdae74e5f99deb4";
const LEGACY_BASE = "0x1e282104732827dcf63bfc958a778f5116330fcc";
const ARB_V2 = "0x3333333333333333333333333333333333333333";
const ZERO = "0x0000000000000000000000000000000000000000";

test("keeper config: Arbitrum stays on the legacy event-only router while ARBITRUM_V2 is unset", () => {
  const legacy = { NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM: LEGACY_ARBITRUM };
  assert.equal(arbitrumMirrorRouterV2Address(legacy), undefined);
  assert.equal(arbitrumRouterCapability(legacy), "event-only");
  assert.equal(executionRouterAddress("arbitrum", legacy), LEGACY_ARBITRUM);
  assert.equal(arbitrumRouterCapability({}), "none");
  assert.equal(arbitrumRouterCapability({ NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2: ZERO }), "none");
  assert.equal(
    arbitrumRouterCapability({ ...legacy, NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2: ZERO }),
    "event-only",
  );
});

test("keeper config: NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2 overrides the legacy Arbitrum router", () => {
  const env = {
    NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM: LEGACY_ARBITRUM,
    NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2: ARB_V2,
  };
  assert.equal(arbitrumMirrorRouterV2Address(env), ARB_V2);
  assert.equal(arbitrumRouterCapability(env), "swap-v2");
  assert.equal(executionRouterAddress("arbitrum", env), ARB_V2);
  // Base resolution is unaffected by the Arbitrum V2 switch.
  assert.equal(
    executionRouterAddress("base", { ...env, NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS: LEGACY_BASE }),
    LEGACY_BASE,
  );
});

const BASE_V2 = "0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851";
const ARBITRUM_V2 = "0x8D2f1624486A706C88a1962D5D5e4CE63212c07A";

test("wrangler configs point Base and Arbitrum at the deployed, verified MirrorRouterV2 routers", () => {
  for (const file of ["../wrangler.jsonc", "../wrangler.keeper.jsonc"]) {
    const vars = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")).vars ?? {};
    assert.equal(vars.NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2, BASE_V2, file);
    assert.equal(vars.NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2, ARBITRUM_V2, file);
    // Legacy addresses stay configured as fallbacks.
    assert.equal(vars.NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS, LEGACY_BASE, file);
    assert.equal(vars.NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM, LEGACY_ARBITRUM, file);
  }
});

test("keeper and site resolve the deployed wrangler V2 addresses", () => {
  const vars = JSON.parse(readFileSync(new URL("../wrangler.keeper.jsonc", import.meta.url), "utf8")).vars;
  assert.equal(executionRouterAddress("base", vars), BASE_V2);
  assert.equal(executionRouterAddress("arbitrum", vars), ARBITRUM_V2);
  const r = siteConfig({
    NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS: vars.NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS,
    NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2: vars.NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2,
    NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM: vars.NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM,
    NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2: vars.NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2,
  });
  assert.equal(r.cap, "swap-v2");
  assert.equal(r.addr, ARBITRUM_V2);
  assert.equal(r.base, "base-swap");
});

// lib/execution-config.ts reads process.env at module load, so evaluate it in a fresh process.
function siteConfig(env) {
  const url = new URL("../lib/execution-config.ts", import.meta.url).href;
  const code = [
    `const m = await import(${JSON.stringify(url)});`,
    "console.log(JSON.stringify({",
    '  cap: m.getMirrorRouterCapability("arbitrum"),',
    '  addr: m.getMirrorRouterAddressForChain("arbitrum") ?? null,',
    "  v2: m.getArbitrumMirrorRouterV2Address() ?? null,",
    '  base: m.getMirrorRouterCapability("base"),',
    "}));",
  ].join("\n");
  const res = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", code],
    { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" },
  );
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim().split("\n").pop());
}

test("site config: Arbitrum is event-only when NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2 is unset", () => {
  const r = siteConfig({ NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM: LEGACY_ARBITRUM });
  assert.equal(r.cap, "event-only");
  assert.equal(r.addr, LEGACY_ARBITRUM);
  assert.equal(r.v2, null);
});

test("site config: Arbitrum reports swap-v2 and uses the V2 address when ARBITRUM_V2 is set", () => {
  const r = siteConfig({
    NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM: LEGACY_ARBITRUM,
    NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2: ARB_V2,
  });
  assert.equal(r.cap, "swap-v2");
  assert.equal(r.addr, ARB_V2);
  assert.equal(r.v2, ARB_V2);
  assert.notEqual(r.base, "base-swap");
});

test("site config: Arbitrum with no router at all is none", () => {
  assert.equal(siteConfig({}).cap, "none");
});

const sha = (h) => createHash("sha256").update(Buffer.from(h.replace(/^0x/, ""), "hex")).digest("hex");
const pad = (a) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
function encodeCtor(keeper, routers, kinds, tokens) {
  const w = (n) => BigInt(n).toString(16).padStart(64, "0");
  const dexLen = 32 + routers.length * 32;
  const kindsLen = 32 + kinds.length * 32;
  const head = pad(keeper) + w(0x80) + w(0x80 + dexLen) + w(0x80 + dexLen + kindsLen);
  const body =
    w(routers.length) +
    routers.map(pad).join("") +
    w(kinds.length) +
    kinds.map(w).join("") +
    w(tokens.length) +
    tokens.map(pad).join("");
  return head + body;
}
const KEEPER = "0xa8312762ee1BAB6015560BE773b3FbB3Ed90a946";

for (const c of [
  {
    file: "contracts/MirrorRouterV2Base.sol",
    routers: ["0x2626664c2603336E57B271c5C0b26F421741e481"],
    kinds: [2],
    tokens: ["0x4200000000000000000000000000000000000006"],
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    initSha: "71cf879be5d6ca904d99483cb9bf119ce75740d76db83ecaec7e4e689ec61692",
  },
  {
    file: "contracts/MirrorRouterV2Arbitrum.sol",
    routers: [
      "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
      "0xE592427A0AEce92De3Edee1F18E0157C05861564",
    ],
    kinds: [2, 1],
    tokens: ["0x82aF49447D8a07e3bd95BD0d56f35241523fBab1"],
    usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    initSha: "d61fbeef13acbdf3e7925c5c9a727a28bb91b3f50166d3313c1c73c923753d51",
  },
]) {
  test(`${c.file} compiles (solc 0.8.20, shanghai, viaIR, optimizer 200) to the audited initCode`, () => {
    const source = readFileSync(new URL(`../${c.file}`, import.meta.url), "utf8");
    assert.match(source, new RegExp(`USDC = ${c.usdc};`));
    assert.doesNotMatch(source, /0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85/i);
    // Source unit name "MirrorRouterV2.sol" matches the audited artifact metadata.
    const out = JSON.parse(
      solc.compile(
        JSON.stringify({
          language: "Solidity",
          sources: { "MirrorRouterV2.sol": { content: source } },
          settings: {
            evmVersion: "shanghai",
            viaIR: true,
            optimizer: { enabled: true, runs: 200 },
            outputSelection: { "*": { "*": ["evm.bytecode.object"] } },
          },
        }),
      ),
    );
    assert.ok(!(out.errors ?? []).some((e) => e.severity === "error"), JSON.stringify(out.errors));
    assert.match(solc.version(), /^0\.8\.20\+/);
    const creation = out.contracts["MirrorRouterV2.sol"].MirrorRouterV2.evm.bytecode.object;
    const init = creation + encodeCtor(KEEPER, c.routers, c.kinds, c.tokens);
    assert.equal(sha(init), c.initSha);
  });
}

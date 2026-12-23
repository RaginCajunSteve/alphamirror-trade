import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const V2 = "0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851";
const LEGACY = "0xefe995d1f4ff06dc0cf08d1bcbdae74e5f99deb4";

for (const file of ["../wrangler.jsonc", "../wrangler.keeper.jsonc"]) {
  test(`${file} points Optimism execution at MirrorRouterV2 and keeps the legacy router`, () => {
    const vars = JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")).vars;
    assert.equal(vars.NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2, V2);
    assert.equal(vars.NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM, LEGACY);
    assert.equal(vars.NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS, "0x1e282104732827dcf63bfc958a778f5116330fcc");
    assert.equal(vars.NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM, LEGACY);
  });
}

test("next.config.ts inlines public wrangler vars into the client build", () => {
  const cfg = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8");
  assert.match(cfg, /env:\s*publicVarsFromWrangler\(\)/);
  assert.match(cfg, /wrangler\.jsonc/);
  assert.match(cfg, /startsWith\("NEXT_PUBLIC_"\)/);
});

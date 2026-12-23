import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DIRECT_DEX_CONFIG, isDirectDexChain } from "../lib/lowest-cost/evm-direct-dex.ts";

test("Optimism is a client-signed direct DEX chain with native USDC and OP SwapRouter02", () => {
  assert.equal(isDirectDexChain("optimism"), true);
  const cfg = DIRECT_DEX_CONFIG.optimism;
  assert.equal(cfg.chainId, 10);
  assert.equal(cfg.kind, "v3");
  assert.equal(cfg.routerAddress.toLowerCase(), "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45");
  assert.ok(cfg.pairs.some((p) => p.tokenInAddress.toLowerCase() === "0x0b2c639c533813f4aa9d7837caf62653d097ff85"
    || p.tokenOutAddress.toLowerCase() === "0x0b2c639c533813f4aa9d7837caf62653d097ff85"));
});

test("copy pages no longer force Solana connect on EVM wallets", () => {
  const form = readFileSync(new URL("../components/MirrorConfigForm.tsx", import.meta.url), "utf8");
  const copy = readFileSync(new URL("../app/copy/[address]/page.tsx", import.meta.url), "utf8");
  assert.ok(form.includes("showSolanaConnect"));
  assert.ok(copy.includes("showSolanaConnect={false}"));
});

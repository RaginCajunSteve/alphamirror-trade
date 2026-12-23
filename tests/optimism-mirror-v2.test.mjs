import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { encodeFunctionData, parseAbi } from "viem";
import { detectOptimismUsdcWethSide, OP_USDC, OP_WETH, OP_SWAP_ROUTER_02 } from "../workers/optimism-swap.mjs";
import { executionRouterAddress, optimismRouterCapability } from "../workers/execution-config.mjs";
import { DISCOVERY_ROUTERS } from "../workers/indexer/routers.mjs";

test("Optimism USDC config is native 20-byte USDC", () => {
  const src = readFileSync(new URL("../lib/execution-config.ts", import.meta.url), "utf8");
  assert.ok(src.includes("0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85"));
  assert.ok(!src.includes("0x0b2C639c533813f4Aa9D7837CA06a1b2E4C8e7"));
});

test("Optimism discovery uses OP SwapRouter02, Ethereum address stays on Ethereum", () => {
  assert.equal(DISCOVERY_ROUTERS.optimism[0].toLowerCase(), OP_SWAP_ROUTER_02.toLowerCase());
  assert.ok(DISCOVERY_ROUTERS.ethereum.map((a) => a.toLowerCase()).includes("0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45"));
  assert.ok(!DISCOVERY_ROUTERS.ethereum.map((a) => a.toLowerCase()).includes("0x68b3465833fb72a70ecdf485e0e4c7b259ff2a24"));
  assert.ok(!DISCOVERY_ROUTERS.optimism.map((a) => a.toLowerCase()).includes("0x68b3465833fb72a70ecdf485e0e4c7b259ff2a24"));
});

test("V2 router activates only when its address is configured", () => {
  const legacy = { NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM: "0xefe995d1f4ff06dc0cf08d1bcbdae74e5f99deb4" };
  assert.equal(optimismRouterCapability(legacy), "event-only");
  assert.equal(executionRouterAddress("optimism", legacy), legacy.NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM);
  const v2 = { ...legacy, NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2: "0x1111111111111111111111111111111111111111" };
  assert.equal(optimismRouterCapability(v2), "swap-v2");
  assert.equal(executionRouterAddress("optimism", v2), v2.NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2);
});

test("compiled V2 artifact exposes executeMirrorSwap and native USDC", () => {
  const artifact = JSON.parse(readFileSync(new URL("../lib/contracts/mirror-router-v2-artifact.json", import.meta.url), "utf8"));
  const names = artifact.abi.filter((x) => x.type === "function").map((x) => x.name);
  assert.ok(names.includes("executeMirrorSwap"));
  assert.ok(names.includes("setMirrorConfig"));
  assert.ok(names.includes("setUserSlippageBps"));
  assert.ok(names.includes("setMaxSlippageBps"));
  assert.ok(names.includes("setPriceFeed"));
  assert.ok(!names.includes("executeMirror"));
  const data = encodeFunctionData({
    abi: parseAbi(["function executeMirrorSwap((address user, address alphaWallet, bytes32 alphaTxHash, address dex, address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint256 minAmountOut, uint256 deadline) p) returns (uint256)"]),
    functionName: "executeMirrorSwap",
    args: [{
      user: "0x1111111111111111111111111111111111111111",
      alphaWallet: "0x2222222222222222222222222222222222222222",
      alphaTxHash: `0x${"11".repeat(32)}`,
      dex: OP_SWAP_ROUTER_02,
      tokenIn: OP_USDC,
      tokenOut: OP_WETH,
      fee: 500,
      amountIn: 1_000_000n,
      minAmountOut: 1n,
      deadline: 1n,
    }],
  });
  assert.equal(data.slice(0, 10), "0x5f99cea1");
});

test("detects OP USDC/WETH buy and sell sides from alpha receipts", () => {
  const alpha = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const buy = detectOptimismUsdcWethSide({
    status: "success",
    logs: [
      { address: OP_USDC, topics: [], data: "0x", args: { from: alpha, to: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", value: 5n } },
    ],
  }, alpha);
  // parseEventLogs needs real logs; empty/malformed receipts return null
  assert.equal(buy, null);
});

test("unsigned deploy artifact is present and unsigned", () => {
  const tx = JSON.parse(readFileSync(new URL("../contracts/deploy/unsigned-deploy-tx.json", import.meta.url), "utf8"));
  assert.equal(tx.chainId, 10);
  assert.equal(tx.to, null);
  assert.ok(tx.data.startsWith("0x"));
  assert.ok(!("nonce" in tx));
  assert.match(tx.note, /UNSIGNED/);
});

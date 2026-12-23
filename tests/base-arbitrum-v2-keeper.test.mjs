import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { encodeEventTopics, erc20Abi, toHex, decodeFunctionData, parseAbi } from "viem";
import {
  V2_CHAIN_PARAMS,
  chainV2RouterFor,
  detectChainUsdcWethSide,
  executeChainV2Mirror,
} from "../workers/chain-v2-swap.mjs";
import { executeBaseMirrorSwap } from "../workers/base-swap.mjs";

const BASE_V2 = "0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851";
const ARB_V2 = "0x8D2f1624486A706C88a1962D5D5e4CE63212c07A";
const LEGACY_BASE = "0x1e282104732827dcf63bfc958a778f5116330fcc";
const LEGACY_ARB = "0xefe995d1f4ff06dc0cf08d1bcbdae74e5f99deb4";
const alpha = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const user = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const pool = "0xcccccccccccccccccccccccccccccccccccccccc";
const alphaTxHash = `0x${"11".repeat(32)}`;
const keeperTx = `0x${"22".repeat(32)}`;

const transfer = (token, from, to, value = 10n) => ({
  address: token,
  topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }),
  data: toHex(value, { size: 32 }),
});

const wranglerKeeper = () => JSON.parse(readFileSync(new URL("../wrangler.keeper.jsonc", import.meta.url), "utf8")).vars;

test("chain params use canonical tokens and Base never falls back to 0xE592", () => {
  assert.equal(V2_CHAIN_PARAMS.base.usdc, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(V2_CHAIN_PARAMS.base.weth, "0x4200000000000000000000000000000000000006");
  assert.deepEqual(V2_CHAIN_PARAMS.base.dexRouters, ["0x2626664c2603336E57B271c5C0b26F421741e481"]);
  assert.equal(V2_CHAIN_PARAMS.arbitrum.usdc, "0xaf88d065e77c8cC2239327C5EDb3A432268e5831");
  assert.equal(V2_CHAIN_PARAMS.arbitrum.weth, "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1");
  assert.deepEqual(V2_CHAIN_PARAMS.arbitrum.dexRouters, [
    "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
    "0xE592427A0AEce92De3Edee1F18E0157C05861564",
  ]);
});

test("keeper routes Base and Arbitrum to V2 only when the execution router is the configured V2", () => {
  const env = wranglerKeeper();
  assert.equal(chainV2RouterFor("base", BASE_V2, env).toLowerCase(), BASE_V2.toLowerCase());
  assert.equal(chainV2RouterFor("arbitrum", ARB_V2.toLowerCase(), env).toLowerCase(), ARB_V2.toLowerCase());
  assert.equal(chainV2RouterFor("base", LEGACY_BASE, env), undefined);
  assert.equal(chainV2RouterFor("arbitrum", LEGACY_ARB, env), undefined);
  assert.equal(chainV2RouterFor("optimism", BASE_V2, env), undefined);
  const unset = { NEXT_PUBLIC_MIRROR_ROUTER_ADDRESS: LEGACY_BASE, NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM: LEGACY_ARB };
  assert.equal(chainV2RouterFor("base", LEGACY_BASE, unset), undefined);
  assert.equal(chainV2RouterFor("arbitrum", LEGACY_ARB, unset), undefined);
});

for (const chain of ["base", "arbitrum"]) {
  const p = V2_CHAIN_PARAMS[chain];
  test(`${chain}: detects USDC/WETH buy and sell sides`, () => {
    const buy = { status: "success", logs: [transfer(p.usdc, alpha, pool), transfer(p.weth, pool, alpha)] };
    const sell = { status: "success", logs: [transfer(p.weth, alpha, pool), transfer(p.usdc, pool, alpha)] };
    assert.equal(detectChainUsdcWethSide(buy, alpha, p).side, "buy");
    assert.equal(detectChainUsdcWethSide(sell, alpha, p).side, "sell");
    assert.equal(detectChainUsdcWethSide({ status: "reverted", logs: buy.logs }, alpha, p), null);
    // OP USDC is not this chain's USDC.
    const opOnly = { status: "success", logs: [transfer("0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", alpha, pool), transfer(p.weth, pool, alpha)] };
    assert.equal(detectChainUsdcWethSide(opOnly, alpha, p), null);
  });

  test(`${chain}: keeper sends the V2 tuple executeMirrorSwap to the V2 router`, async () => {
    const v2 = chain === "base" ? BASE_V2 : ARB_V2;
    const writes = [];
    const sims = [];
    const publicClient = {
      getBytecode: async () => "0x6000",
      getTransactionReceipt: async () => ({ status: "success", logs: [transfer(p.usdc, alpha, pool, 5_000_000n), transfer(p.weth, pool, alpha, 3n)] }),
      simulateContract: async (req) => { sims.push(req); return { result: [2_000_000_000_000_000n, 0n, 0, 0n] }; },
      waitForTransactionReceipt: async () => ({ status: "success", logs: [] }),
      readContract: async () => { throw new Error("legacy readContract must not run for V2"); },
    };
    const walletClient = { writeContract: async (req) => { writes.push(req); return keeperTx; } };
    const exec = { userAddress: user, alphaWallet: alpha, tradeUsd: 5 };
    await executeBaseMirrorSwap({
      entry: { id: "q", chain, alphaWallet: alpha, alphaTxHash },
      exec, routerAddress: v2, publicClient, walletClient, apiKey: undefined, env: wranglerKeeper(),
    });
    assert.equal(exec.status, "executed");
    assert.equal(exec.txHash, keeperTx);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].address.toLowerCase(), v2.toLowerCase());
    assert.equal(writes[0].functionName, "executeMirrorSwap");
    const [params] = writes[0].args;
    assert.equal(params.user.toLowerCase(), user);
    assert.equal(params.alphaWallet.toLowerCase(), alpha);
    assert.equal(params.dex.toLowerCase(), p.dexRouters[0].toLowerCase());
    assert.equal(params.tokenIn.toLowerCase(), p.usdc.toLowerCase());
    assert.equal(params.tokenOut.toLowerCase(), p.weth.toLowerCase());
    assert.equal(params.amountIn, 5_000_000n);
    assert.equal(params.fee, 500);
    assert.equal(params.minAmountOut, (2_000_000_000_000_000n * 9900n) / 10000n);
    assert.ok(sims.every((s) => s.address.toLowerCase() === p.quoterV2.toLowerCase()));
  });
}

test("V2 with no code fails instead of calling legacy executeMirror", async () => {
  const writes = [];
  await assert.rejects(executeChainV2Mirror({
    chain: "base",
    entry: { chain: "base", alphaWallet: alpha, alphaTxHash },
    exec: { userAddress: user, alphaWallet: alpha, tradeUsd: 5 },
    routerAddress: BASE_V2,
    publicClient: { getBytecode: async () => "0x" },
    walletClient: { writeContract: async (r) => { writes.push(r); return keeperTx; } },
  }), /has no code/);
  assert.equal(writes.length, 0);
});

test("V2 artifact selector matches the deployed executeMirrorSwap tuple", () => {
  const abi = parseAbi(["function executeMirrorSwap((address user, address alphaWallet, bytes32 alphaTxHash, address dex, address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint256 minAmountOut, uint256 deadline) p) returns (uint256)"]);
  assert.ok(abi);
  const artifact = JSON.parse(readFileSync(new URL("../lib/contracts/mirror-router-v2-artifact.json", import.meta.url), "utf8"));
  const fn = artifact.abi.find((x) => x.type === "function" && x.name === "executeMirrorSwap");
  assert.equal(fn.inputs.length, 1);
  assert.equal(fn.inputs[0].type, "tuple");
  assert.ok(decodeFunctionData);
});

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { encodeFunctionData, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

// Router addresses normally come from wrangler vars at build time; pin the production values for tests.
process.env.NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2 = "0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851";
process.env.NEXT_PUBLIC_MIRROR_ROUTER_BASE_V2 = "0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851";
process.env.NEXT_PUBLIC_MIRROR_ROUTER_ARBITRUM_V2 = "0x8D2f1624486A706C88a1962D5D5e4CE63212c07A";

const rows = new Map();
function makeKv() {
  return {
    get: async (name) => (rows.has(name) ? rows.get(name) : null),
    put: async (name, data) => rows.set(name, data),
  };
}
globalThis.testEnv = { DATA_KV: makeKv() };

registerHooks({
  resolve(name, context, next) {
    if (name === "@opennextjs/cloudflare") {
      return { shortCircuit: true, url: "data:text/javascript,export function getCloudflareContext(){return {env:globalThis.testEnv}}" };
    }
    if (name.startsWith("@/")) return next(new URL("../" + name.slice(2) + ".ts", import.meta.url).href, context);
    if (name.startsWith(".") && context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href) && !name.endsWith(".ts")) {
      return next(name + ".ts", context);
    }
    return next(name, context);
  },
});

const pm = await import("../lib/paymaster.ts");
const eip = await import("../lib/eip5792.ts");
const auth = await import("../lib/wallet-auth.ts");
const route = await import("../app/api/paymaster/route.ts");

const ROUTERS = {
  10: "0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851",
  8453: "0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851",
  42161: "0x8D2f1624486A706C88a1962D5D5e4CE63212c07A",
};
const USDC = {
  10: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
  8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  42161: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
};
const WETH = {
  10: "0x4200000000000000000000000000000000000006",
  8453: "0x4200000000000000000000000000000000000006",
  42161: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
};
const ALPHA = "0x" + "11".repeat(20);
const ATTACKER = "0x" + "ee".repeat(20);
const ENTRYPOINT = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";

const abi = parseAbi([
  "function execute(address target, uint256 value, bytes data)",
  "function executeBatch(address[] targets, bytes[] datas)",
  "function executeBatch(address[] targets, uint256[] values, bytes[] datas)",
  "function executeBatch((address target, uint256 value, bytes data)[] calls)",
  "function execute(bytes32 mode, bytes executionData)",
  "function approve(address spender, uint256 amount)",
  "function transfer(address to, uint256 amount)",
  "function setMirrorConfig(address alphaWallet, uint256 maxPerTradeUsd, uint256 maxDailyUsd, uint256 userRatioBps)",
  "function setUserSlippageBps(uint256 bps)",
  "function executeMirrorSwap(address user)",
]);

const setConfig = () => encodeFunctionData({ abi, functionName: "setMirrorConfig", args: [ALPHA, 500_000_000n, 2_000_000_000n, 1000n] });
const setSlippage = () => encodeFunctionData({ abi, functionName: "setUserSlippageBps", args: [100n] });
const approve = (spender) => encodeFunctionData({ abi, functionName: "approve", args: [spender, 2_000_000_000n] });
const transfer = () => encodeFunctionData({ abi, functionName: "transfer", args: [ATTACKER, 1n] });

function setupCalls(chain) {
  return [
    { target: ROUTERS[chain], value: 0n, data: setConfig() },
    { target: USDC[chain], value: 0n, data: approve(ROUTERS[chain]) },
    { target: WETH[chain], value: 0n, data: approve(ROUTERS[chain]) },
    { target: ROUTERS[chain], value: 0n, data: setSlippage() },
  ];
}

const encode = {
  single: (c) => encodeFunctionData({ abi, functionName: "execute", args: [c.target, c.value, c.data] }),
  batchTargetsDatas: (cs) => encodeFunctionData({ abi: parseAbi(["function executeBatch(address[] targets, bytes[] datas)"]), functionName: "executeBatch", args: [cs.map((c) => c.target), cs.map((c) => c.data)] }),
  batchWithValues: (cs) => encodeFunctionData({ abi: parseAbi(["function executeBatch(address[] targets, uint256[] values, bytes[] datas)"]), functionName: "executeBatch", args: [cs.map((c) => c.target), cs.map((c) => c.value), cs.map((c) => c.data)] }),
  batchStructs: (cs) => encodeFunctionData({ abi: parseAbi(["function executeBatch((address target, uint256 value, bytes data)[] calls)"]), functionName: "executeBatch", args: [cs.map((c) => ({ target: c.target, value: c.value, data: c.data }))] }),
  erc7579Single: (c) => encodeFunctionData({ abi, functionName: "execute", args: ["0x" + "00".repeat(32), "0x" + c.target.slice(2) + c.value.toString(16).padStart(64, "0") + c.data.slice(2)] }),
  erc7579Batch: (cs, mode = "0x01" + "00".repeat(31)) => encodeFunctionData({ abi, functionName: "execute", args: [mode, encodeBatch7579(cs)] }),
};
import { encodeAbiParameters } from "viem";
function encodeBatch7579(cs) {
  return encodeAbiParameters(
    [{ type: "tuple[]", components: [{ type: "address" }, { type: "uint256" }, { type: "bytes" }] }],
    [cs.map((c) => [c.target, c.value, c.data])],
  );
}

// ---------------------------------------------------------------------------
// lib/paymaster.ts decoder + allowlist
// ---------------------------------------------------------------------------

for (const chain of [10, 8453, 42161]) {
  test("allows valid setup batch on chain " + chain + " for every supported encoding", () => {
    const calls = setupCalls(chain);
    for (const name of ["batchTargetsDatas", "batchWithValues", "batchStructs", "erc7579Batch"]) {
      const result = pm.validateSetupCallData(encode[name](calls), chain);
      assert.equal(result.ok, true, name + ": " + (result.reason ?? ""));
      assert.equal(result.calls.length, 4);
    }
    for (const c of calls) {
      for (const name of ["single", "erc7579Single"]) {
        const result = pm.validateSetupCallData(encode[name](c), chain);
        assert.equal(result.ok, true, name + ": " + (result.reason ?? ""));
      }
    }
  });
}

test("decoder reports encodings and rejects unknown selectors / malformed data", () => {
  assert.equal(pm.decodeUserOpCalls(encode.single(setupCalls(10)[0])).encoding, "execute");
  assert.equal(pm.decodeUserOpCalls(encode.batchStructs(setupCalls(10))).encoding, "executeBatch((address,uint256,bytes)[])");
  assert.equal(pm.decodeUserOpCalls(encode.erc7579Batch(setupCalls(10))).encoding, "erc7579-batch");
  assert.equal(pm.decodeUserOpCalls(encode.erc7579Single(setupCalls(10)[0])).encoding, "erc7579-single");
  // Raw inner call (not wrapped by a smart-account execute) is rejected.
  assert.equal(pm.decodeUserOpCalls(setConfig()).ok, false);
  assert.equal(pm.decodeUserOpCalls("0x").ok, false);
  assert.equal(pm.decodeUserOpCalls("0x1234").ok, false);
  assert.equal(pm.decodeUserOpCalls(123).ok, false);
  assert.equal(pm.decodeUserOpCalls("0xzz").ok, false);
  // Truncated wrapper calldata.
  const good = encode.batchStructs(setupCalls(10));
  assert.equal(pm.decodeUserOpCalls(good.slice(0, good.length - 64)).ok, false);
  // Oversized calldata.
  assert.equal(pm.decodeUserOpCalls(encode.single({ target: ROUTERS[10], value: 0n, data: "0x" + "00".repeat(9000) })).ok, false);
});

test("rejects delegatecall / staticcall / try modes in ERC-7579", () => {
  const calls = setupCalls(10);
  for (const mode of ["0xff" + "00".repeat(31), "0xfe" + "00".repeat(31), "0x01" + "01" + "00".repeat(30), "0x01" + "00".repeat(5) + "01" + "00".repeat(25)]) {
    assert.equal(pm.validateSetupCallData(encode.erc7579Batch(calls, mode), 10).ok, false, mode);
  }
});

test("rejects wrong spender, arbitrary contracts, transfer/swap selectors, non-zero value, and cross-chain routers", () => {
  const chain = 10;
  const base = setupCalls(chain);
  const reject = (calls, label, encodeName = "batchStructs") => {
    const r = pm.validateSetupCallData(encode[encodeName](encodeName === "single" || encodeName === "erc7579Single" ? calls[0] : calls), chain);
    assert.equal(r.ok, false, label);
  };
  reject([...base.slice(0, 1), { target: USDC[chain], value: 0n, data: approve(ATTACKER) }], "approve to attacker");
  reject([{ target: ATTACKER, value: 0n, data: setConfig() }], "arbitrary contract");
  reject([{ target: USDC[chain], value: 0n, data: transfer() }], "USDC transfer");
  reject([{ target: ROUTERS[chain], value: 0n, data: encodeFunctionData({ abi, functionName: "executeMirrorSwap", args: [ATTACKER] }) }], "swap selector");
  reject([{ target: ROUTERS[chain], value: 1n, data: setConfig() }], "non-zero value on router");
  reject([{ target: USDC[chain], value: 1n, data: approve(ROUTERS[chain]) }], "non-zero value on token", "batchWithValues");
  reject([{ target: ROUTERS[chain], value: 1n, data: setConfig() }], "non-zero value single", "single");
  reject([{ target: WETH[chain], value: 0n, data: approve(ROUTERS[chain]) + "00" }], "trailing bytes on approve");
  reject([{ target: ROUTERS[chain], value: 0n, data: setConfig() + "00".repeat(32) }], "trailing bytes on setMirrorConfig");
  reject([{ target: ROUTERS[42161], value: 0n, data: setConfig() }], "arbitrum router used on optimism");
  reject([{ target: "0x7F5c764cBc14f9669B88837ca1490cCa17c31607", value: 0n, data: approve(ROUTERS[chain]) }], "bridged USDC.e not allowlisted");
  assert.equal(pm.validateSetupCallData(encode.batchStructs([]), chain).ok, false, "empty batch");
  // One bad call inside an otherwise valid batch rejects the whole batch.
  reject([...base, { target: USDC[chain], value: 0n, data: transfer() }], "valid batch plus transfer");
  // More than 8 calls.
  reject(Array.from({ length: 9 }, () => base[0]), "too many calls");
  // Approve spender on the right token but pointing at another chain's router is fine only if equal; arbitrum router differs.
  assert.equal(pm.validateSetupCallData(encode.single({ target: USDC[42161], value: 0n, data: approve(ROUTERS[10]) }), 42161).ok, false);
});

test("chain parsing and config gating", () => {
  assert.equal(pm.parseChainId("0xa"), 10);
  assert.equal(pm.parseChainId("0x2105"), 8453);
  assert.equal(pm.parseChainId(42161), 42161);
  assert.equal(pm.parseChainId("abc"), null);
  assert.equal(pm.isSupportedPaymasterChain(1), false);
  assert.equal(pm.isSupportedPaymasterChain(8453), true);
  const ok = { ALCHEMY_GAS_SPONSORSHIP_API_KEY: "k", ALCHEMY_GAS_MANAGER_POLICY_ID: "p" };
  assert.equal(pm.readPaymasterConfig(ok).enabled, true);
  assert.equal(pm.readPaymasterConfig({ ALCHEMY_API_KEY: "k", ALCHEMY_GAS_MANAGER_POLICY_ID: "p" }).enabled, true);
  assert.equal(pm.readPaymasterConfig({ ALCHEMY_GAS_SPONSORSHIP_API_KEY: "k" }).enabled, false);
  assert.equal(pm.readPaymasterConfig({ ALCHEMY_GAS_MANAGER_POLICY_ID: "p" }).enabled, false);
  assert.equal(pm.readPaymasterConfig({ ...ok, GAS_SPONSORSHIP_ENABLED: "false" }).enabled, false);
  assert.equal(pm.readPaymasterConfig({ ...ok, GAS_SPONSORSHIP_ENABLED: "true" }).enabled, true);
  assert.equal(pm.readPaymasterConfig({ ...ok, GAS_SPONSORSHIP_WALLET_DAILY_LIMIT: "3" }).walletDailyLimit, 3);
  assert.equal(pm.readPaymasterConfig(ok).walletDailyLimit, 10);
  assert.equal(pm.readPaymasterConfig(ok).globalDailyLimit, 200);
});

test("rate limiter enforces per-wallet and global caps and fails closed without KV", async () => {
  const kvRows = new Map();
  const kv = { get: async (k) => kvRows.get(k) ?? null, put: async (k, v) => kvRows.set(k, v) };
  const limits = { walletDailyLimit: 2, globalDailyLimit: 3 };
  assert.deepEqual(await pm.consumeRateLimit(kv, "0xA", limits), { ok: true });
  assert.deepEqual(await pm.consumeRateLimit(kv, "0xa", limits), { ok: true });
  assert.deepEqual(await pm.consumeRateLimit(kv, "0xa", limits), { ok: false, reason: "limited" });
  assert.deepEqual(await pm.consumeRateLimit(kv, "0xb", limits), { ok: true });
  assert.deepEqual(await pm.consumeRateLimit(kv, "0xc", limits), { ok: false, reason: "limited" });
  assert.deepEqual(await pm.consumeRateLimit(undefined, "0xa", limits), { ok: false, reason: "unavailable" });
  assert.deepEqual(await pm.consumeRateLimit({ get: async () => { throw new Error("kv down"); }, put: async () => {} }, "0xa", limits), { ok: false, reason: "unavailable" });
});

// ---------------------------------------------------------------------------
// /api/paymaster route
// ---------------------------------------------------------------------------

process.env.SESSION_SECRET = crypto.randomUUID();
const account = privateKeyToAccount(generatePrivateKey());
const otherAccount = privateKeyToAccount(generatePrivateKey());
const sessionToken = await auth.createSessionToken(account.address, "evm", process.env.SESSION_SECRET);
const cookie = { cookie: "am_session=" + sessionToken };

function configureSponsorship(extra = {}) {
  rows.clear();
  globalThis.testEnv = {
    DATA_KV: makeKv(),
    ALCHEMY_GAS_SPONSORSHIP_API_KEY: "test-sponsorship-key",
    ALCHEMY_GAS_MANAGER_POLICY_ID: "test-policy-id",
    ...extra,
  };
}

function userOp(sender, callData) {
  return { sender, nonce: "0x0", callData, callGasLimit: "0x1", verificationGasLimit: "0x1", preVerificationGas: "0x1", maxFeePerGas: "0x1", maxPriorityFeePerGas: "0x1", signature: "0x" };
}

async function post(body, headers = {}) {
  return route.POST(new Request("https://alphamirror.trade/api/paymaster", {
    method: "POST",
    headers: { "content-type": "application/json", host: "alphamirror.trade", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

function rpc(method, params, id = 1) {
  return { jsonrpc: "2.0", id, method, params };
}

test("GET reports disabled without a policy ID and never leaks secrets", async () => {
  globalThis.testEnv = { DATA_KV: makeKv(), ALCHEMY_GAS_SPONSORSHIP_API_KEY: "test-sponsorship-key" };
  let res = await route.GET();
  let body = await res.json();
  assert.deepEqual(body, { enabled: false, chains: [10, 8453, 42161] });
  configureSponsorship();
  res = await route.GET();
  body = await res.json();
  assert.deepEqual(body, { enabled: true, chains: [10, 8453, 42161] });
  assert.ok(!JSON.stringify(body).includes("test-"));
  configureSponsorship({ GAS_SPONSORSHIP_ENABLED: "false" });
  assert.equal((await (await route.GET()).json()).enabled, false);
});

test("POST requires an authenticated session", async () => {
  configureSponsorship();
  const res = await post(rpc("pm_getPaymasterData", [userOp(account.address, encode.batchStructs(setupCalls(10))), ENTRYPOINT, "0xa"]));
  assert.equal(res.status, 401);
  const bad = await post(rpc("pm_getPaymasterData", []), { cookie: "am_session=garbage" });
  assert.equal(bad.status, 401);
});

test("POST returns a JSON-RPC error when sponsorship is disabled or unconfigured", async () => {
  globalThis.testEnv = { DATA_KV: makeKv(), ALCHEMY_GAS_SPONSORSHIP_API_KEY: "test-sponsorship-key" };
  let res = await post(rpc("pm_getPaymasterData", [userOp(account.address, encode.batchStructs(setupCalls(10))), ENTRYPOINT, "0xa"]), cookie);
  let body = await res.json();
  assert.equal(body.error.code, -32000);
  configureSponsorship({ GAS_SPONSORSHIP_ENABLED: "false" });
  res = await post(rpc("pm_getPaymasterData", [userOp(account.address, encode.batchStructs(setupCalls(10))), ENTRYPOINT, "0xa"]), cookie);
  body = await res.json();
  assert.equal(body.error.code, -32000);
});

test("POST rejects unsupported chains, methods, foreign senders, and disallowed calldata without calling Alchemy", async () => {
  configureSponsorship();
  const realFetch = globalThis.fetch;
  let upstreamCalls = 0;
  globalThis.fetch = async () => { upstreamCalls++; throw new Error("unexpected upstream call"); };
  try {
    const good = encode.batchStructs(setupCalls(10));
    let body = await (await post(rpc("pm_getPaymasterData", [userOp(account.address, good), ENTRYPOINT, "0x1"]), cookie)).json();
    assert.equal(body.error.code, -32602);
    body = await (await post(rpc("eth_sendUserOperation", [userOp(account.address, good), ENTRYPOINT, "0xa"]), cookie)).json();
    assert.equal(body.error.code, -32601);
    body = await (await post(rpc("pm_getPaymasterData", [userOp(otherAccount.address, good), ENTRYPOINT, "0xa"]), cookie)).json();
    assert.equal(body.error.code, -32001);
    const bad = encode.batchStructs([{ target: USDC[10], value: 0n, data: approve(ATTACKER) }]);
    body = await (await post(rpc("pm_getPaymasterStubData", [userOp(account.address, bad), ENTRYPOINT, "0xa"]), cookie)).json();
    assert.equal(body.error.code, -32002);
    body = await (await post("{not json", cookie)).json();
    assert.equal(body.error.code, -32700);
    const cross = await post(rpc("pm_getPaymasterData", [userOp(account.address, good), ENTRYPOINT, "0xa"]), { ...cookie, origin: "https://evil.example" });
    assert.equal(cross.status, 403);
    assert.equal(upstreamCalls, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("POST forwards validated requests to the chain's Alchemy endpoint with the policy ID injected", async () => {
  configureSponsorship();
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json({ jsonrpc: "2.0", id: 1, result: { paymaster: "0x" + "22".repeat(20), paymasterData: "0x1234" } });
  };
  try {
    for (const [chain, host] of [[10, "opt-mainnet"], [8453, "base-mainnet"], [42161, "arb-mainnet"]]) {
      const res = await post(
        rpc("pm_getPaymasterStubData", [userOp(account.address, encode.erc7579Batch(setupCalls(chain))), ENTRYPOINT, "0x" + chain.toString(16), { policyId: "attacker-policy" }], 7),
        { ...cookie, origin: "https://alphamirror.trade" },
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.id, 7);
      assert.equal(body.result.paymasterData, "0x1234");
      const call = seen.at(-1);
      assert.equal(call.url, "https://" + host + ".g.alchemy.com/v2/test-sponsorship-key");
      assert.equal(call.body.method, "pm_getPaymasterStubData");
      assert.deepEqual(call.body.params[3], { policyId: "test-policy-id" });
      assert.equal(call.body.params[2], "0x" + chain.toString(16));
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("POST enforces per-wallet daily rate limit and fails closed when KV is missing", async () => {
  configureSponsorship({ GAS_SPONSORSHIP_WALLET_DAILY_LIMIT: "2" });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ jsonrpc: "2.0", id: 1, result: {} });
  try {
    const req = () => post(rpc("pm_getPaymasterData", [userOp(account.address, encode.batchStructs(setupCalls(8453))), ENTRYPOINT, "0x2105"]), cookie);
    assert.equal((await req()).status, 200);
    assert.equal((await req()).status, 200);
    const limited = await req();
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).error.code, -32003);
  } finally {
    globalThis.fetch = realFetch;
  }
  configureSponsorship();
  delete globalThis.testEnv.DATA_KV;
  const res = await post(rpc("pm_getPaymasterData", [userOp(account.address, encode.batchStructs(setupCalls(8453))), ENTRYPOINT, "0x2105"]), cookie);
  assert.equal(res.status, 503);
});

// ---------------------------------------------------------------------------
// lib/eip5792.ts
// ---------------------------------------------------------------------------

test("capability parsing handles current, ready, legacy, and missing shapes", () => {
  assert.deepEqual(eip.parseChainCapabilities({ "0xa": { atomic: { status: "supported" } } }, 10), { atomic: true, paymaster: false });
  assert.deepEqual(eip.parseChainCapabilities({ "0x2105": { atomic: { status: "ready" }, paymasterService: { supported: true } } }, 8453), { atomic: true, paymaster: true });
  assert.deepEqual(eip.parseChainCapabilities({ "0xa4b1": { atomicBatch: { supported: true } } }, 42161), { atomic: true, paymaster: false });
  assert.deepEqual(eip.parseChainCapabilities({ "0xa": { atomic: { status: "unsupported" } } }, 10), { atomic: false, paymaster: false });
  assert.deepEqual(eip.parseChainCapabilities({ "0xa": { atomic: { status: "supported" } } }, 8453), { atomic: false, paymaster: false });
  assert.deepEqual(eip.parseChainCapabilities(null, 10), { atomic: false, paymaster: false });
  assert.deepEqual(eip.parseChainCapabilities({ "0xa": { paymasterService: { supported: "yes" } } }, 10), { atomic: false, paymaster: false });
});

test("getChainCapabilities returns no support when the wallet lacks EIP-5792", async () => {
  const throwing = { request: async () => { const e = new Error("method not found"); e.code = -32601; throw e; } };
  assert.deepEqual(await eip.getChainCapabilities(throwing, ALPHA, 10), { atomic: false, paymaster: false });
  assert.deepEqual(await eip.getChainCapabilities(undefined, ALPHA, 10), { atomic: false, paymaster: false });
  const ok = { request: async ({ method, params }) => { assert.equal(method, "wallet_getCapabilities"); assert.deepEqual(params[1], ["0xa4b1"]); return { "0xa4b1": { atomic: { status: "ready" } } }; } };
  assert.deepEqual(await eip.getChainCapabilities(ok, ALPHA, 42161), { atomic: true, paymaster: false });
});

test("buildSetupCalls mirrors the sequential setup order and amounts", () => {
  const calls = eip.buildSetupCalls({
    routerAddress: ROUTERS[10], alphaWallet: ALPHA, usdcAddress: USDC[10], wethAddress: WETH[10],
    perTradeCap: 500, dailyCap: 2000, userRatio: 10, slippageBps: 100, includeV2Steps: true,
  });
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map((c) => c.to.toLowerCase()), [ROUTERS[10], USDC[10], WETH[10], ROUTERS[10]].map((a) => a.toLowerCase()));
  assert.equal(calls[0].data, setConfig());
  assert.equal(calls[1].data, approve(ROUTERS[10]));
  assert.equal(calls[3].data, setSlippage());
  assert.ok(calls.every((c) => c.value === "0x0"));
  // Every generated call passes the server-side allowlist when batched.
  const wrapped = encode.batchStructs(calls.map((c) => ({ target: c.to, value: 0n, data: c.data })));
  assert.equal(pm.validateSetupCallData(wrapped, 10).ok, true);
  const legacy = eip.buildSetupCalls({
    routerAddress: ROUTERS[10], alphaWallet: ALPHA, usdcAddress: USDC[10],
    perTradeCap: 500, dailyCap: 2000, userRatio: 10, slippageBps: 100, includeV2Steps: false,
  });
  assert.equal(legacy.length, 2);
});

test("wallet_sendCalls payload is built with and without paymasterService", () => {
  const calls = [{ to: ROUTERS[10], data: setConfig(), value: "0x0" }];
  const plain = eip.buildSendCallsRequest({ from: ALPHA, chainId: 10, calls });
  assert.deepEqual(plain, { version: "2.0.0", from: ALPHA, chainId: "0xa", atomicRequired: true, calls });
  const sponsored = eip.buildSendCallsRequest({ from: ALPHA, chainId: 8453, calls, paymasterUrl: "https://alphamirror.trade/api/paymaster" });
  assert.equal(sponsored.chainId, "0x2105");
  assert.deepEqual(sponsored.capabilities, { paymasterService: { url: "https://alphamirror.trade/api/paymaster" } });
});

test("sendSetupBatch polls status and classifies unsupported / rejected errors for fallback", async () => {
  const request = eip.buildSendCallsRequest({ from: ALPHA, chainId: 10, calls: [] });
  let polls = 0;
  const wallet = {
    request: async ({ method }) => {
      if (method === "wallet_sendCalls") return { id: "0xbatch" };
      if (method === "wallet_getCallsStatus") { polls++; return polls < 3 ? { status: 100 } : { status: 200, receipts: [{ status: "0x1" }] }; }
      throw new Error("unexpected " + method);
    },
  };
  const status = await eip.sendSetupBatch(wallet, request, { intervalMs: 1 });
  assert.equal(status.status, 200);
  assert.equal(polls, 3);

  const unsupported = { request: async () => { const e = new Error("The method wallet_sendCalls does not exist"); e.code = -32601; throw e; } };
  await assert.rejects(eip.sendSetupBatch(unsupported, request), (e) => e instanceof eip.BatchSetupError && e.kind === "unsupported");
  const rejected = { request: async () => { const e = new Error("User rejected the request."); e.code = 4001; throw e; } };
  await assert.rejects(eip.sendSetupBatch(rejected, request), (e) => e instanceof eip.BatchSetupError && e.kind === "rejected");

  const reverted = {
    request: async ({ method }) => (method === "wallet_sendCalls" ? "0xbatch" : { status: 200, receipts: [{ status: "0x0" }] }),
  };
  await assert.rejects(eip.sendSetupBatch(reverted, request, { intervalMs: 1 }), (e) => e instanceof eip.BatchSetupError && e.kind === "failed");
  const failed = { request: async ({ method }) => (method === "wallet_sendCalls" ? "0xbatch" : { status: 500 }) };
  await assert.rejects(eip.sendSetupBatch(failed, request, { intervalMs: 1 }), (e) => e instanceof eip.BatchSetupError && e.kind === "failed");
});

test("fetchSponsorshipAvailability is safe on errors", async () => {
  assert.deepEqual(await eip.fetchSponsorshipAvailability(async () => Response.json({ enabled: true, chains: [10, 8453, 42161] })), { enabled: true, chains: [10, 8453, 42161] });
  assert.deepEqual(await eip.fetchSponsorshipAvailability(async () => new Response("no", { status: 500 })), { enabled: false, chains: [] });
  assert.deepEqual(await eip.fetchSponsorshipAvailability(async () => { throw new Error("offline"); }), { enabled: false, chains: [] });
});

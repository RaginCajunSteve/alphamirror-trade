import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import test from "node:test";
import { BaseError, decodeAbiParameters, keccak256, parseTransaction, recoverTransactionAddress, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import artifact from "../lib/contracts/mirror-router-artifact.json" with { type: "json" };

// Substitute only the two pinned identities in memory. No runtime test bypass.
const token = randomUUID();
const key = generatePrivateKey();
const keeper = privateKeyToAccount(key).address;
const hooks = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/workers/base-router-deploy-hook.mjs")) return loaded;
    return { ...loaded, source: loaded.source.toString()
      .replace("a3afb3d523caafcaf40b92b500d7815c4b233001d78133c35937f04a753180b4", createHash("sha256").update(token).digest("hex"))
      .replace("0xa8312762ee1BAB6015560BE773b3FbB3Ed90a946", keeper) };
  },
});
const { default: worker } = await import("../workers/pipeline-cron.mjs");
hooks.deregister();

const path = "/__deploy-base-router-once";
function fixture(t, options = {}) {
  const writes = [], sends = [], calls = [];
  const env = {
    MIRROR_KEEPER_PRIVATE_KEY: options.key ?? key.slice(2),
    RPC_URL_BASE: "https://rpc.invalid",
    ALCHEMY_API_KEY: "test-alchemy-key",
    DATA_KV: {
      async get(k, type) {
        assert.equal(k, "tmp:base-router-deploy:v1");
        assert.equal(type, "json");
        return writes.at(-1) ?? options.previous ?? null;
      },
      async put(k, value) {
        assert.equal(k, "tmp:base-router-deploy:v1");
        writes.push(JSON.parse(value));
      },
    },
  };
  t.mock.method(globalThis, "fetch", async (request, init) => {
    const rpc = new Request(request, init);
    assert.equal(rpc.url, "https://base-mainnet.g.alchemy.com/v2/test-alchemy-key");
    assert.equal(rpc.method, "POST");
    const { id, method, params } = await rpc.json();
    calls.push(method);
    if (options.rateLimited) return new Response("Too many requests", { status: 429 });
    let result = {
      eth_chainId: options.chain ?? "0x2105", eth_getBalance: options.balance ?? "0xffffffffffffff",
      eth_estimateGas: "0x100000", eth_gasPrice: "0x64", eth_getTransactionCount: "0x2",
      eth_call: toHex(100n, { size: 32 }), eth_blockNumber: "0x10",
    }[method];
    if (method === "eth_sendRawTransaction") {
      sends.push(params[0]);
      result = keccak256(params[0]);
      assert.deepEqual(writes.at(-1), { txHash: result, deployer: keeper, status: "sent" });
      if (options.fail) throw new Error(key);
    }
    if (method === "eth_getTransactionByHash") result = { hash: params[0], blockNumber: "0x10", from: keeper, nonce: "0x2" };
    if (method === "eth_getTransactionReceipt") {
      result = {
        transactionHash: params[0], contractAddress: "0x" + "1".repeat(40), status: "0x1",
        blockNumber: "0x10", gasUsed: "0x10", effectiveGasPrice: "0x64", logs: [],
      };
    }
    if (result === undefined) throw new Error(method);
    return Response.json({ id, jsonrpc: "2.0", result });
  });
  function call(auth = token, route = path, method = "POST") {
    return worker.fetch(new Request("https://worker.invalid" + route, {
      method, headers: auth ? { Authorization: "Bearer " + auth } : {},
    }), env, {});
  }
  return { env, call, calls, sends, writes };
}

test("only the authenticated POST route reaches the keeper", async t => {
  const { call, calls } = fixture(t);
  assert.equal((await call(null)).status, 401);
  assert.equal((await call("wrong")).status, 401);
  assert.equal((await call(token, "/")).status, 404);
  assert.equal((await call(token, path, "GET")).status, 404);
  assert.deepEqual(calls, []);
});

for (const [name, options] of Object.entries({
  keeper: { key: generatePrivateKey() },
  chain: { chain: "0x1" },
  margin: { balance: toHex(0x100000n * 100n) },
})) {
  test("reject invalid " + name, async t => {
    const { call, sends, writes } = fixture(t, options);
    assert.equal((await call()).status, 409);
    assert.equal(sends.length + writes.length, 0);
  });
}

test("ambiguous broadcast stays locked and errors are redacted", async t => {
  const { call, sends, writes } = fixture(t, { fail: true });
  const response = await call();
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: "failed", stage: "broadcast", name: "HttpRequestError",
    short: "HttpRequestError HTTP request failed.",
  });
  const retry = await call();
  assert.equal(retry.status, 409);
  assert.deepEqual(await retry.json(), writes[0]);
  assert.equal(sends.length, 1);
});

test("deploy once with expected creation data and return stored receipt", async t => {
  const { call, sends, writes } = fixture(t, { key: ` \n" ${key}\n" ` });
  const response = await call();
  assert.equal(response.status, 200);
  const record = await response.json();
  assert.deepEqual(record, {
    status: "confirmed", txHash: keccak256(sends[0]), deployer: keeper,
    contractAddress: "0x" + "1".repeat(40), blockNumber: "16", gasUsed: "16",
    effectiveGasPrice: "100", feeWei: "1600",
  });
  assert.deepEqual(await (await call()).json(), record);
  assert.equal(writes.length, 2);
  assert.equal(sends.length, 1);
  assert.equal(await recoverTransactionAddress({ serializedTransaction: sends[0] }), keeper);
  const tx = parseTransaction(sends[0]);
  assert.equal(tx.chainId, 8453);
  assert.equal(tx.to, undefined);
  assert.equal(tx.value ?? 0n, 0n);
  const prefix = "0x" + artifact.bytecode;
  assert.ok(tx.data.startsWith(prefix));
  const args = decodeAbiParameters(artifact.abi[0].inputs, "0x" + tx.data.slice(prefix.length));
  assert.deepEqual(args.map(a => a.toLowerCase()), [
    keeper, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0x0000000000001fF3684f28c67538d4D072C22734",
  ].map(a => a.toLowerCase()));
});

test("missing key stops before KV or RPC", async t => {
  const { env, call, calls } = fixture(t);
  delete env.MIRROR_KEEPER_PRIVATE_KEY;
  const response = await call();
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { stage: "load-key" });
  assert.deepEqual(calls, []);
});

test("quoted bare key reaches KV and diagnostics omit sensitive text", async t => {
  const { env, call, calls } = fixture(t, { key: ` '\n${key.slice(2)}'\n` });
  for (const message of [keeper, key, token]) {
    env.DATA_KV.get = async () => { throw Object.assign(new BaseError(message), { code: -32000 }); };
    const response = await call();
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), {
      error: "failed", stage: "kv-read", name: "BaseError", short: "BaseError -32000",
    });
  }
  assert.deepEqual(calls, []);
});

test("untrusted error names are replaced and numeric status survives", async t => {
  const { env, call } = fixture(t);
  env.DATA_KV.get = async () => { throw { name: token, status: 503, message: key }; };
  assert.deepEqual(await (await call()).json(), {
    error: "failed", stage: "kv-read", name: "Error", short: "Error 503",
  });
});

const checkPath = "/__deploy-base-router-rpc-check";

test("RPC check requires authenticated POST and only reads the chain ID", async t => {
  const { env, call, calls, sends, writes } = fixture(t);
  const reads = [];
  for (const field of Object.keys(env)) {
    if (field === "ALCHEMY_API_KEY") continue;
    Object.defineProperty(env, field, { get() { reads.push(field); } });
  }
  assert.equal((await call(null, checkPath)).status, 401);
  assert.equal((await call("wrong", checkPath)).status, 401);
  assert.equal((await call(token, checkPath, "GET")).status, 404);
  assert.equal((await call(token, checkPath + "/")).status, 404);
  assert.deepEqual(calls, []);
  const response = await call(token, checkPath);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { rpc: "alchemy", httpStatus: 200, chainId: "0x2105" });
  assert.deepEqual(calls, ["eth_chainId"]);
  assert.deepEqual(reads, []);
  assert.deepEqual(sends, []);
  assert.deepEqual(writes, []);
});

test("RPC check reports upstream rate limiting without returning the body", async t => {
  const { call, calls } = fixture(t, { rateLimited: true });
  const response = await call(token, checkPath);
  assert.deepEqual(await response.json(), { rpc: "alchemy", httpStatus: 429, chainId: null });
  assert.deepEqual(calls, ["eth_chainId"]);
});

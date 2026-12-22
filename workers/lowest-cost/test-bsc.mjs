import assert from "node:assert/strict";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { calculateScaled, getTrackedBscAlphas, runBscDetection } from "./cloudflare-lowest-cost-keeper.js";

for (const [perTrade, expected] of [
  ["42", "42"], [42, "42"], [" 12.5 ", "12"], [12.5, "12"], ["0.99", "0"],
  [0, "0"], ["0", "0"], [200, "100"], [-1, "100"], ["-0.5", "100"]
]) {
  assert.equal(calculateScaled(" 100 ", { perTrade }), expected);
}
for (const invalid of [null, undefined, true, false, {}, [1], NaN, Infinity, "", " ", "bad", "1.2.3", "12abc"]) {
  assert.equal(calculateScaled("100", { perTrade: invalid }), "100");
  assert.equal(calculateScaled(invalid, { perTrade: "1" }), "0");
}
assert.equal(calculateScaled(-1), "0");
assert.equal(calculateScaled("-10"), "0");
assert.equal(calculateScaled(123), "123");
assert.equal(calculateScaled("123", null), "123");
assert.equal(calculateScaled("9007199254740995", { perTrade: "9007199254740993.99" }), "9007199254740993");
console.log("Base unit scaling checks passed");

const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
const env = {
  HELIUS_WEBHOOK_AUTH: randomUUID(),
  SESSION_SECRET: randomUUID(),
  DB: {
    prepare(sql) {
      const stmt = db.prepare(sql);
      const bind = (...args) => ({
        all: () => ({ results: stmt.all(...args) }),
        run: () => stmt.run(...args)
      });
      return { ...bind(), bind };
    }
  }
};
const cursor = () => db.prepare("SELECT last_block FROM bsc_scan_state WHERE id=1").get()?.last_block;
const count = () => db.prepare("SELECT count(*) AS n FROM pending_bsc_mirrors").get().n;
const alpha = "0x" + "ab".repeat(20);
const other = "0x" + "cd".repeat(20);
const hex = n => "0x" + n.toString(16);
const topic = address => "0x" + address.slice(2).padStart(64, "0");
function swap(block, id, address = alpha) {
  return {
    blockNumber: hex(block), transactionHash: "0x" + id.toString(16).padStart(64, "0"),
    topics: ["0x", "0x", topic(address)], data: "0x" + "1".padStart(64, "0") + "0".repeat(192)
  };
}

let latest = 1000;
let logs = [];
let failMethod;
const methods = [];
const ranges = [];
const receipts = [];
const calls = [];
const publicNode = "https://bsc-rpc.publicnode.com";
let rejectFirst;
let requirePublicNode = true;
globalThis.fetch = async (rpc, options) => {
  const { method, params } = JSON.parse(options.body);
  calls.push({ rpc, method, params, headers: new Headers(options.headers) });
  methods.push(method);
  if (requirePublicNode && method === "eth_getLogs" && rpc !== publicNode) {
    return new Response(null, { status: 403 });
  }
  if (method === rejectFirst && rpc === calls[0].rpc) {
    return Response.json({ error: { code: -32005, message: "limit exceeded" } });
  }
  if (method === failMethod) return Response.json({ error: { message: "simulated failure" } });
  switch (method) {
    case "eth_blockNumber":
      return Response.json({ result: hex(latest) });
    case "eth_getLogs": {
      const { fromBlock, toBlock, topics } = params[0];
      ranges.push([fromBlock, toBlock]);
      assert.deepEqual([...topics[2]].sort(), [topic(alpha), topic(other)]);
      return Response.json({ result: logs });
    }
    case "eth_getTransactionReceipt":
      receipts.push(params[0]);
      return Response.json({ result: { logs: [] } });
    default:
      assert.fail("Unexpected RPC method " + method);
  }
};
assert.deepEqual(await getTrackedBscAlphas(env), []);
await runBscDetection(env);
assert.deepEqual(methods, []);
assert.equal(cursor(), undefined);
const track = db.prepare("INSERT INTO user_mirrors (user_id, alpha_wallet, chain) VALUES (?, ?, 'bsc')");
track.run("first", alpha);
track.run("second", other);
logs = [swap(999, 1), swap(999, 1, other), swap(999, 1)];
await runBscDetection(env);
assert.deepEqual(methods, ["eth_blockNumber", "eth_getLogs", "eth_getLogs", "eth_getLogs", "eth_getTransactionReceipt"]);
assert.deepEqual(calls.map(call => call.rpc), [
  "https://bsc-dataseed.bnbchain.org", "https://bsc-dataseed.bnbchain.org",
  "https://bsc-dataseed.nariox.org", publicNode, publicNode
]);
for (const { headers } of calls) {
  assert.equal(headers.get("User-Agent"), "alphamirror-keeper/1.0");
  assert.equal(headers.get("Accept"), "application/json");
}
assert.deepEqual(calls[1].params, calls[2].params);
assert.deepEqual(calls[2].params, calls[3].params);
requirePublicNode = false;
assert.deepEqual(ranges, [[hex(600), hex(1000)]]);
assert.equal(cursor(), 1000);
assert.deepEqual(receipts, [logs[0].transactionHash]);
assert.equal(count(), 2);

logs = [];
await runBscDetection(env);
latest = 990;
await runBscDetection(env);
assert.equal(ranges.length, 1);
assert.equal(cursor(), 1000);
latest = 3010;
await runBscDetection(env);
assert.deepEqual(ranges.at(-1), [hex(1001), hex(3000)]);
assert.equal(cursor(), 3000);

logs = [swap(3001, 2)];
for (failMethod of ["eth_getLogs", "eth_getTransactionReceipt"]) {
  calls.length = 0;
  await assert.rejects(runBscDetection(env));
  const attempts = calls.filter(call => call.method === failMethod);
  assert.equal(attempts.length, 8);
  assert.equal(new Set(attempts.map(call => call.rpc)).size, attempts.length);
  assert.equal(cursor(), 3000);
}
failMethod = undefined;
db.exec("CREATE TRIGGER reject_insert BEFORE INSERT ON pending_bsc_mirrors BEGIN SELECT RAISE(FAIL, 'test insert failure'); END");
await assert.rejects(runBscDetection(env), /test insert failure/);
assert.equal(cursor(), 3000);
db.exec("DROP TRIGGER reject_insert");
calls.length = 0;
rejectFirst = "eth_getTransactionReceipt";
await runBscDetection(env);
rejectFirst = undefined;
assert.deepEqual(calls.map(call => call.method), [
  "eth_blockNumber", "eth_getLogs", "eth_getTransactionReceipt", "eth_getTransactionReceipt"
]);
assert.notEqual(calls[2].rpc, calls[3].rpc);
assert.deepEqual(calls[2].params, calls[3].params);
assert.deepEqual(ranges.at(-1), [hex(3001), hex(3010)]);
assert.equal(cursor(), 3010);
assert.equal(count(), 3);

// The 101st distinct receipt overflows a block shared by two alphas.
// Return logs out of order, then replay the entire overflow block next run.
latest = 3020;
const overflow = [swap(3013, 103), swap(3013, 104, other)];
logs = [...overflow, ...Array.from({ length: 99 }, (_, i) => swap(3011, 3 + i))];
receipts.length = 0;
await runBscDetection(env);
assert.ok(receipts.length >= 99 && receipts.length <= 100);
assert.equal(cursor(), 3012);
logs = overflow;
await runBscDetection(env);
assert.deepEqual(ranges.at(-1), [hex(3013), hex(3020)]);
assert.equal(cursor(), 3020);
assert.equal(count(), 104);

// A crowded first block must finish even when the next matching block is later.
latest = 3030;
const crowded = Array.from({ length: 102 }, (_, i) => swap(3021, 105 + i));
const later = swap(3025, 207);
logs = [later, ...crowded, crowded.at(-1)];
receipts.length = 0;
await runBscDetection(env);
assert.equal(cursor(), 3021);
assert.deepEqual(receipts, crowded.map(log => log.transactionHash));
assert.equal(count(), 206);
logs = [later];
await runBscDetection(env);
assert.deepEqual(ranges.at(-1), [hex(3022), hex(3030)]);
assert.equal(cursor(), 3030);
assert.equal(count(), 207);

db.exec("UPDATE user_mirrors SET active=0");
methods.length = 0;
latest++;
await runBscDetection(env);
assert.deepEqual(methods, []);
assert.equal(cursor(), 3030);
console.log("BSC cursor, retry, deduplication and receipt limit checks passed");

crypto.subtle.timingSafeEqual ??= timingSafeEqual;
const iat = Math.floor(Date.now() / 1000);
const payload = Buffer.from(JSON.stringify({ sub: "first", chain: "evm", iat, exp: iat + 86400 })).toString("base64url");
const bearer = "Bearer " + payload + "." + createHmac("sha256", env.SESSION_SECRET).update(payload).digest("base64url");
function post(path, data, authorization) {
  return worker.fetch(new Request("https://worker.invalid" + path, {
    method: "POST", body: typeof data === "string" ? data : JSON.stringify(data),
    headers: authorization ? { Authorization: authorization } : {}
  }), env);
}
const webhook = "/solana-webhook";
assert.equal((await post(webhook, "{")).status, 401);
for (const data of ["{", null, false, 42, [null], [{}, 1], [[]]]) {
  assert.equal((await post(webhook, data, env.HELIUS_WEBHOOK_AUTH)).status, 400);
}
for (const data of [{}, [{}, {}]]) {
  assert.equal((await post(webhook, data, env.HELIUS_WEBHOOK_AUTH)).status, 200);
}
for (const [path, field] of [["/record-solana-mirror", "jupiterTx"], ["/mark-bsc-mirror-done", "txHash"]]) {
  assert.equal((await post(path, "{")).status, 401);
  for (const data of [null, [], { alpha: " " }, { alpha, userId: 1 }, { alpha, [field]: {} }, { alpha, [field]: 1 }]) {
    assert.equal((await post(path, data, bearer)).status, 400);
  }
  assert.equal((await post(path, { alpha, [field]: null }, bearer)).status, 200);
}
db.close();
console.log("Worker request validation checks passed");

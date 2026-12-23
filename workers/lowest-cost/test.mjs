import assert from "node:assert/strict";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "./cloudflare-lowest-cost-keeper.js";

// Node exposes the Workers timingSafeEqual primitive on node:crypto.
crypto.subtle.timingSafeEqual ??= timingSafeEqual;
const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
const user = "0x" + "ab".repeat(20);
db.prepare("INSERT INTO user_mirrors (user_id, alpha_wallet, chain, caps) VALUES (?, 'alpha', 'solana', ?)").run(user, JSON.stringify({ perTrade: "42" }));
db.prepare("INSERT INTO user_mirrors (user_id, alpha_wallet, chain) VALUES (?, 'alpha', 'bsc')").run(user);
let ignoredPending = 0;
const env = {
  HELIUS_API_KEY: randomUUID(),
  SESSION_SECRET: randomUUID(),
  DB: {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return { run: () => stmt.run(), all: () => ({ results: stmt.all() }), bind: (...args) => ({
        run: () => {
          const result = stmt.run(...args);
          if (/INSERT .*INTO pending_/i.test(sql) && result.changes === 0) ignoredPending++;
          return result;
        },
        all: () => ({ results: stmt.all(...args) })
      }) };
    }
  }
};
const site = "https://alphamirror.trade";
function request(path, body, headers = {}) {
  return worker.fetch(new Request(site + path, body === undefined ? { headers } : {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body)
  }), env);
}
const rpc = (body, headers) => request("/solana-rpc", body, headers);
const call = { jsonrpc: "2.0", id: 1, method: "getBalance", params: ["alpha"] };
const reply = { jsonrpc: "2.0", id: 1, result: { value: 42 } };
let calls = 0;
let respond = () => Response.json(reply);
globalThis.fetch = async (url, options) => {
  calls++;
  if (url.startsWith("https://mainnet.helius-rpc.com/") || url.startsWith("https://mainnet.global.z2.helius-rpc.com/")) {
    assert.ok(env.HELIUS_API_KEY);
    assert.ok(new URL(url).searchParams.get("api-key") === env.HELIUS_API_KEY);
  } else {
    assert.ok(
      url === "https://api.mainnet-beta.solana.com" ||
      url === env.RPC_URL_SOLANA ||
      url === env.CHAINSTACK_SOLANA_RPC_URL,
    );
  }
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "manual");
  assert.ok([call, { ...call, method: "getSlot" }].some(expected =>
    JSON.stringify(JSON.parse(options.body)) === JSON.stringify(expected)));
  return respond(url);
};
const response = await rpc(call, { Origin: site });
assert.equal(response.status, 200);
const body = await response.text();
assert.ok(!body.includes(env.HELIUS_API_KEY));
assert.deepEqual(JSON.parse(body), reply);
const rpcError = { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "failed to deserialize transaction" } };
respond = () => Response.json(rpcError);
const errorResponse = await rpc(call);
assert.equal(errorResponse.status, 200);
assert.deepEqual(await errorResponse.json(), rpcError);
assert.equal((await rpc({ ...call, method: "getSlot" })).status, 200);
const denied = { method: "getProgramAccounts" };
assert.equal((await rpc(denied)).status, 403);
assert.equal((await rpc([call, denied])).status, 403);
assert.equal((await rpc()).status, 405);
assert.equal((await rpc(call, { Origin: site + ".invalid" })).status, 403);
assert.equal((await rpc("invalid")).status, 400);
assert.equal((await rpc("é".repeat(32769))).status, 413);
const key = env.HELIUS_API_KEY;
delete env.HELIUS_API_KEY;
respond = () => Response.json(reply);
assert.equal((await rpc(call)).status, 200);
env.HELIUS_API_KEY = key;
assert.equal(calls, 4);
for (respond of [
  url => new Response(url, { status: 500 }),
  () => new Response("redirect", { status: 302 }),
  () => new Response("not json", { status: 200 }),
  url => { throw new Error(url); }
]) {
  const failure = await rpc(call);
  assert.equal(failure.status, 502);
  assert.equal(await failure.text(), "RPC unavailable");
}
respond = url => Response.json({ result: url });
const leakedHelius = await rpc(call);
assert.equal(leakedHelius.status, 200);
assert.equal((await leakedHelius.json()).result, "https://api.mainnet-beta.solana.com");
assert.ok(calls >= 8);
console.log("RPC checks passed");

const webhook = "/solana-webhook";
const swap = { type: "SWAP", feePayer: "alpha", signature: "sig",
  tokenTransfers: [{ mint: "in", amount: "100" }, { mint: "out", amount: "10" }] };
let errors = 0;
const { error } = console;
try {
  console.error = () => errors++;
  assert.equal((await request(webhook, swap)).status, 401);
  env.HELIUS_WEBHOOK_AUTH = randomUUID();
  assert.equal((await request(webhook, swap, { Authorization: randomUUID() })).status, 401);
  assert.equal((await request(webhook, swap)).status, 401);
  assert.equal(db.prepare("SELECT count(*) AS n FROM solana_moves").get().n, 0);
  // A rejected SQLite insert must not prevent processing the next event.
  db.exec("CREATE TRIGGER reject_bad BEFORE INSERT ON solana_moves WHEN NEW.signature='bad' BEGIN SELECT RAISE(FAIL,'bad event'); END");
  const batch = [{ ...swap, signature: "bad" }, swap];
  assert.equal((await request(webhook, batch, { Authorization: env.HELIUS_WEBHOOK_AUTH })).status, 200);
} finally {
  console.error = error;
}
assert.equal(errors, 1);
const rows = db.prepare("SELECT * FROM pending_solana_mirrors").all();
assert.equal(rows.length, 1);
assert.deepEqual({ ...rows[0] }, { id: 1, user_id: user, alpha_wallet: "alpha",
  move_signature: "sig", scaled_amount: "42", created_at: rows[0].created_at,
  status: "pending", executed_tx: null });
assert.ok(rows[0].created_at > 0);
async function replay() {
  assert.equal((await request(webhook, swap, { Authorization: env.HELIUS_WEBHOOK_AUTH })).status, 200);
  assert.equal(db.prepare("SELECT count(*) AS n FROM pending_solana_mirrors").get().n, 1);
}
await replay();

// Exercise both storePending branches against SQLite without any network.
const refreshEvents = [];
globalThis.fetch = async (url, options) => {
  if (url.startsWith(site)) {
    refreshEvents.push(url);
    await Promise.resolve();
    refreshEvents.push("settled");
    if (url.includes("window=90d")) throw new Error("simulated fetch failure");
    return new Response(null, { status: 200 });
  }
  const { method, params } = JSON.parse(options.body);
  const responses = {
    eth_blockNumber: "0x1000",
    eth_getLogs: [{ blockNumber: "0x1000", topics: [null, null, params[0]?.topics?.[2][0]], data: "0x" + "1".padStart(64, "0") + "0".repeat(192), transactionHash: "move" }],
    eth_getTransactionReceipt: { logs: [] }
  };
  return Response.json({ result: responses[method] });
};
await worker.scheduled({}, env);
const expectedRefresh = ["30d", "90d", "180d"].flatMap(window => [
  `${site}/api/leaderboard?window=${window}&refresh=1`, "settled"
]);
assert.deepEqual(refreshEvents, expectedRefresh);
refreshEvents.length = 0;
assert.equal(db.prepare("SELECT count(*) AS n FROM pending_bsc_mirrors").get().n, 1);

function sessionToken(sub = user, chain = "evm", exp = Math.floor(Date.now() / 1000) + 86400) {
  const payload = Buffer.from(JSON.stringify({ sub, chain, iat: exp - 86400, exp })).toString("base64url");
  return payload + "." + createHmac("sha256", env.SESSION_SECRET).update(payload).digest("base64url");
}
const token = sessionToken();
const cookie = { Cookie: "other=1; am_session=" + token + "; tail=2" };
const bearer = { Authorization: "Bearer " + token };
const solUser = "So11111111111111111111111111111111111111112";
const solAuth = { Authorization: "Bearer " + sessionToken(solUser, "solana") };
for (const path of ["/pending-mirrors", "/pending-bsc"]) {
  assert.equal((await request(path)).status, 401);
  assert.equal((await request(path, undefined, { Cookie: "am_session=" + sessionToken(user, "evm", 1) })).status, 401);
  const forged = sessionToken(solUser, "solana").split(".")[0] + "." + token.split(".")[1];
  assert.equal((await request(path, undefined, { Authorization: "Bearer " + forged })).status, 401);
  assert.equal((await request(path + "?userId=other", undefined, cookie)).status, 403);
  assert.equal((await request(path + "?userId=" + solUser.toLowerCase(), undefined, solAuth)).status, 403);
  const other = await request(path, undefined, solAuth);
  assert.equal(other.status, 200);
  assert.deepEqual((await other.json()).pending, []);
  const res = await request(path + "?userId=" + user.toUpperCase(), undefined, bearer);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).pending.length, path === "/pending-bsc" ? 1 : 2);
}
const { pending } = await (await request("/pending-mirrors", undefined, cookie)).json();
const sol = pending.find(row => row.chain === "solana");
assert.deepEqual([sol.token_in, sol.token_out, sol.amount_in], ["in", "out", "42"]);
console.log("Webhook and SQLite checks passed");

for (const [path, chain] of [["/record-solana-mirror", "solana"], ["/mark-bsc-mirror-done", "bsc"]]) {
  assert.equal((await request(path)).status, 405);
  assert.equal((await request(path, {})).status, 401);
  assert.equal((await request(path, { userId: "other", alpha: "alpha" }, cookie)).status, 403);
  for (const invalid of ["bad", {}, { userId: user, alpha: null }, { alpha: " " }]) {
    assert.equal((await request(path, invalid, cookie)).status, 400);
  }
  const table = "pending_" + chain + "_mirrors";
  assert.equal((await request(path, { alpha: "alpha" }, solAuth)).status, 200);
  assert.equal(db.prepare(`SELECT status FROM ${table}`).get().status, "pending");
  const data = chain === "solana" ? { alpha: "alpha", jupiterTx: "sig" } : { userId: user.toUpperCase(), alpha: "alpha", txHash: "hash" };
  const done = await request(path, data, chain === "solana" ? cookie : bearer);
  assert.equal(done.status, 200);
  assert.equal(await done.text(), "ok");
  if (chain === "solana") await replay();
  else {
    // Replay the same block to exercise the unique index despite the new cursor.
    db.exec("UPDATE bsc_scan_state SET last_block = 4095");
    await worker.scheduled({}, env);
  }
  const rows = db.prepare(`SELECT * FROM ${table}`).all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "done");
  assert.equal(rows[0].executed_tx, chain === "solana" ? "sig" : "hash");
}
// Two replayed webhooks and one repeated BSC scan must be ignored without database errors.
assert.deepEqual(refreshEvents, expectedRefresh);
assert.equal(ignoredPending, 3);
delete env.SESSION_SECRET;
assert.equal((await request("/pending-mirrors", undefined, cookie)).status, 503);
assert.equal((await request("/record-solana-mirror", {}, bearer)).status, 503);
db.close();
console.log("Mirror completion and replay checks passed");

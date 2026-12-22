import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import bs58 from "bs58";

// Resolve Next's TS aliases under Node 24 and isolate storage from disk and live KV.
const rows = new Map();
globalThis.testEnv = {
  DATA_KV: {
    get: async name => structuredClone(rows.get(name)),
    put: async (name, data) => rows.set(name, JSON.parse(data)),
  },
};
registerHooks({
  resolve(name, context, next) {
    if (name === "@opennextjs/cloudflare") {
      return { shortCircuit: true, url: "data:text/javascript,export function getCloudflareContext(){return {env:globalThis.testEnv}}" };
    }
    if (name.startsWith("@/")) return next(new URL("../" + name.slice(2) + ".ts", import.meta.url).href, context);
    if (name.startsWith(".") && context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href)
        && !name.endsWith(".ts")) return next(name + ".ts", context);
    return next(name, context);
  },
});

const auth = await import("../lib/wallet-auth.ts");
const routes = {};
for (const path of ["auth/nonce", "auth/verify", "auth/session", "auth/logout", "mirrors", "executions"]) {
  routes[path] = await import("../app/api/" + path + "/route.ts");
}
async function call(status, method, path, headers = {}, body) {
  const request = new Request("https://alphamirror.trade/api/" + path, {
    method, headers, body: JSON.stringify(body),
  });
  const response = await routes[path.split("?")[0]][method](request);
  assert.equal(response.status, status, method + " " + path.split("?")[0]);
  return response;
}

const account = privateKeyToAccount(generatePrivateKey());
const address = account.address;
const noncePath = "auth/nonce?chain=evm&address=" + address;
delete process.env.SESSION_SECRET;
await call(503, "GET", noncePath);
await call(503, "GET", "mirrors");
await call(503, "GET", "auth/session");
const secret = process.env.SESSION_SECRET = crypto.randomUUID();
const admin = { "x-ops-secret": globalThis.testEnv.OPS_ADMIN_SECRET = crypto.randomUUID() };
await call(400, "GET", "auth/nonce?chain=solana&address=bad");
await call(400, "GET", "auth/nonce?chain=evm&address=bad");
assert.deepEqual(await (await call(200, "GET", "auth/session")).json(), { authenticated: false });

async function login(proof) {
  assert.ok(await auth.verifyChallengeAndSignature(proof));
  assert.ok(!await auth.verifySessionToken(proof.challengeToken, secret));
  const result = await call(200, "POST", "auth/verify", {}, proof);
  const { address, chain } = proof;
  assert.deepEqual(await result.json(), { ok: true, address, chain });
  const cookie = result.headers.get("set-cookie");
  for (const flag of ["HttpOnly", "Path=/", "SameSite=Lax", "Max-Age=86400", "Secure"]) {
    assert.ok(cookie.split("; ").includes(flag));
  }
  const token = cookie.split(";")[0].slice("am_session=".length);
  const session = await auth.verifySessionToken(token, secret);
  assert.equal(session.sub, address);
  assert.equal(session.exp - session.iat, 86400);
  const headers = { cookie: "other=1; am_session=" + token };
  const check = await call(200, "GET", "auth/session", headers);
  assert.deepEqual(await check.json(), { authenticated: true, address, chain });
  return { headers, token };
}

const challenge = await (await call(200, "GET", noncePath)).json();
assert.ok(challenge.message.includes("alphamirror.trade"));
const proof = { ...challenge, address, chain: "evm", signature: await account.signMessage(challenge) };
const evm = await login(proof);
const bearer = { authorization: "Bearer " + evm.token };
const other = privateKeyToAccount(generatePrivateKey());
for (const change of [
  { address: other.address }, { message: challenge.message + "!" },
  { signature: await other.signMessage(challenge) }, { challengeToken: challenge.challengeToken + "!" },
]) await call(401, "POST", "auth/verify", {}, { ...proof, ...change });
const realNow = Date.now;
try {
  Date.now = () => challenge.expiresAt;
  await call(401, "POST", "auth/verify", {}, proof);
  Date.now = () => realNow() + 86400_000;
  await call(401, "GET", "mirrors", bearer);
} finally {
  Date.now = realNow;
}

const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
const solAddress = bs58.encode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
const solChallenge = await auth.issueChallenge(solAddress, "solana");
const bytes = new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(solChallenge.message)));
const solProof = { ...solChallenge, address: solAddress, chain: "solana", signature: Buffer.from(bytes).toString("base64") };
const sol = await login(solProof);
// Exercise the standalone Worker with credentials issued by the actual app.
const { default: worker } = await import("../workers/lowest-cost/cloudflare-lowest-cost-keeper.js");
for (const [headers, expected] of [[evm.headers, address], [{ authorization: "Bearer " + sol.token }, solAddress]]) {
  let bound;
  const DB = { prepare: () => ({ bind: user => {
    bound = user;
    return { all: () => ({ results: [] }) };
  } }) };
  const request = new Request("https://alphamirror.trade/pending-bsc", { headers });
  assert.equal((await worker.fetch(request, { DB, SESSION_SECRET: secret })).status, 200);
  assert.equal(bound, expected);
}
for (const signature of [bytes, [...bytes], bs58.encode(bytes), Buffer.from(bytes).toString("hex")]) {
  assert.ok(await auth.verifyChallengeAndSignature({ ...solProof, signature }));
}
await call(401, "POST", "auth/verify", {}, { ...solProof, signature: Array(64).fill(0) });

for (const method of ["GET", "POST", "PATCH", "PUT", "DELETE"]) {
  await call(401, method, "mirrors");
  const path = method === "GET" ? "mirrors?user=" + solAddress : "mirrors";
  await call(403, method, path, evm.headers, method === "GET" ? undefined : { userAddress: solAddress });
}
const forged = await auth.createSessionToken(address, "evm", crypto.randomUUID());
await call(401, "GET", "mirrors", { authorization: "Bearer " + forged });
const create = async headers => (await (await call(200, "POST", "mirrors", headers, { alphaWallet: other.address })).json()).mirror;
const mine = await create(bearer);
const theirs = await create(sol.headers);
assert.equal(mine.userAddress, address);
const list = async (headers, suffix = "") => (await (await call(200, "GET", "mirrors" + suffix, headers)).json()).mirrors;
assert.deepEqual(await list(evm.headers, "?user=" + address.toLowerCase()), [mine]);
assert.equal((await list(admin)).length, 2);
assert.deepEqual(await list(admin, "?user=" + solAddress), [theirs]);
const wrongCase = solAddress.replace(/[a-zA-Z]/, c => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
await call(403, "GET", "mirrors?user=" + wrongCase, sol.headers);
for (const method of ["PUT", "PATCH"]) {
  await call(403, method, "mirrors", bearer, { id: theirs.id, status: "paused" });
  await call(403, method, "mirrors", bearer, { id: mine.id, userAddress: solAddress });
  await call(200, method, "mirrors", bearer, { id: mine.id, status: "paused" });
}
const ids = [mine.id, theirs.id];
await call(403, "PATCH", "mirrors", bearer, { ids, status: "active" });
await call(403, "DELETE", "mirrors", bearer, { ids });
assert.equal((await list(bearer))[0].status, "paused");
await call(200, "PATCH", "mirrors", bearer, { ids: [mine.id], status: "active" });
await call(403, "DELETE", "mirrors?id=" + theirs.id, bearer);
await call(403, "DELETE", "mirrors?id=" + mine.id + "&user=" + solAddress, bearer);
await call(200, "DELETE", "mirrors?id=" + mine.id, bearer);
assert.deepEqual(await list(admin), [theirs]);

// Removal: single + bulk, via JSON body, via ?ids= query, and with stripped/empty DELETE bodies.
async function rawDelete(status, path, headers, body) {
  const request = new Request("https://alphamirror.trade/api/" + path, { method: "DELETE", headers, body });
  const response = await routes.mirrors.DELETE(request);
  assert.equal(response.status, status, "DELETE " + path + " body=" + JSON.stringify(body));
  return response;
}
const jsonHeaders = { ...bearer, "content-type": "application/json" };
{
  // single, JSON body form
  const a = await create(bearer);
  const res = await rawDelete(200, "mirrors", jsonHeaders, JSON.stringify({ userAddress: address, ids: [a.id] }));
  assert.deepEqual((await res.json()).removed, [a.id]);

  // single, query form, no body at all
  const b = await create(bearer);
  await rawDelete(200, "mirrors?ids=" + b.id + "&userAddress=" + address, bearer, undefined);

  // single, query form, empty-string body with Content-Type (some mobile stacks)
  const c = await create(bearer);
  await rawDelete(200, "mirrors?ids=" + c.id, { ...bearer, "content-type": "application/json" }, "");

  // bulk, query + body together (dashboard client sends both)
  const d = await create(bearer);
  const e = await create(bearer);
  const bulk = await rawDelete(200, "mirrors?ids=" + d.id + "," + e.id + "&userAddress=" + address, jsonHeaders,
    JSON.stringify({ userAddress: address, ids: [d.id, e.id] }));
  assert.deepEqual((await bulk.json()).removed.sort(), [d.id, e.id].sort());

  // bulk, query form with stripped body (empty string)
  const f = await create(bearer);
  const g = await create(bearer);
  await rawDelete(200, "mirrors?ids=" + f.id + "," + g.id, jsonHeaders, "");

  // bulk, JSON body only
  const h = await create(bearer);
  const i = await create(bearer);
  await rawDelete(200, "mirrors", jsonHeaders, JSON.stringify({ userAddress: address, ids: [h.id, i.id] }));

  // EVM owner check is case-insensitive: mirror stored lowercase, session checksummed.
  const j = await create(bearer);
  const stored = rows.get("mirrors.json");
  rows.set("mirrors.json", stored.map(m => m.id === j.id ? { ...m, userAddress: m.userAddress.toLowerCase() } : m));
  await rawDelete(200, "mirrors?ids=" + j.id, bearer, undefined);

  // errors are explicit JSON
  assert.deepEqual(await (await rawDelete(400, "mirrors", jsonHeaders, "")).json(), { error: "Missing or invalid mirror ids" });
  await rawDelete(400, "mirrors", jsonHeaders, "{not json");
  await rawDelete(404, "mirrors?ids=mirror-does-not-exist", bearer, undefined);
  await rawDelete(403, "mirrors?ids=" + theirs.id, bearer, undefined);
  await rawDelete(403, "mirrors?ids=" + theirs.id + "&userAddress=" + solAddress, bearer, undefined);
  assert.deepEqual(await list(admin), [theirs]);
}

rows.set("mirror-executions.json", [address, solAddress, wrongCase].map(userAddress => ({ userAddress, platformFeeUsd: 1 })));
await call(401, "GET", "executions");
await call(403, "GET", "executions?user=" + address, sol.headers);
for (const headers of [{}, bearer, { "x-ops-secret": crypto.randomUUID() }]) {
  await call(401, "GET", "executions?revenue=1", headers);
}
const data = await (await call(200, "GET", "executions", sol.headers)).json();
assert.deepEqual(data, { executions: [{ userAddress: solAddress, platformFeeUsd: 1 }] });
assert.ok((await (await call(200, "GET", "executions?revenue=1", admin)).json()).revenue);
assert.ok((await call(200, "POST", "auth/logout")).headers.get("set-cookie").includes("Max-Age=0"));
console.log("Wallet authentication, mirror ownership and execution access tests passed");

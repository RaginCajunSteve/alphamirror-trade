import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Use the real route and storage code with an in-memory Cloudflare binding.
const rows = new Map();
globalThis.testEnv = {
  SESSION_SECRET: crypto.randomUUID(),
  OPS_ADMIN_SECRET: crypto.randomUUID(),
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

const { getDataContext } = await import("../lib/data-adapter.ts");
assert.ok((await getDataContext()).kv === globalThis.testEnv.DATA_KV);
const { createSessionToken, issueChallenge } = await import("../lib/wallet-auth.ts");
const routes = {
  mirrors: await import("../app/api/mirrors/route.ts"),
  "mirror-queue": await import("../app/api/mirror-queue/route.ts"),
  "auth/verify": await import("../app/api/auth/verify/route.ts"),
};

async function call(status, path, method, headers, body) {
  const request = new Request("https://alphamirror.trade/api/" + path, {
    method, headers, body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = await routes[path.split("?")[0]][method](request);
  assert.equal(response.status, status, method + " " + path + (path === "mirrors" ? " " + JSON.stringify(body) : ""));
  if (path === "mirror-queue") assert.equal(response.headers.get("cache-control"), "private, no-store");
  const data = await response.json();
  if (status === 400) assert.equal(typeof data.error, "string");
  return data;
}

const address = "0x" + "1".repeat(40);
const other = "0x" + "2".repeat(40);
async function session(user) {
  const token = await createSessionToken(user, "evm", globalThis.testEnv.SESSION_SECRET);
  return { authorization: "Bearer " + token };
}
const mine = await session(address);
const theirs = await session(other);
const admin = { "x-ops-secret": globalThis.testEnv.OPS_ADMIN_SECRET };

const proof = { ...await issueChallenge(address, "evm"), address, chain: "evm", signature: "invalid" };
for (const body of ["{", null, [], 1, {}, ...["address", "chain", "message", "signature", "challengeToken"]
  .flatMap(key => [{ ...proof, [key]: undefined }, { ...proof, [key]: 42 }])]) {
  assert.deepEqual(await call(400, "auth/verify", "POST", {}, body), { error: "Invalid request" });
}
await call(401, "auth/verify", "POST", {}, proof);

const config = {
  userAddress: address, alphaWallet: "0x" + "Ab".repeat(20), mode: "paper",
  perTradeCapUsd: 0, dailyCapUsd: 12.5, userRatioPct: 100, allowedChains: ["bsc"],
};
const { mirror } = await call(200, "mirrors", "POST", mine, config);
const { id } = mirror;
assert.deepEqual((await call(200, "mirrors", "PATCH", mine, { ...mirror, status: "paused" })).mirror,
  { ...mirror, status: "paused" });
await call(200, "mirrors", "PUT", mine, { id, userRatioPct: 0 });
const before = structuredClone(rows.get("mirrors.json"));
for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
  await call(401, "mirrors", method, {}, "{");
  await call(403, "mirrors", method, mine, { userAddress: other });
  for (const body of ["{", null, [], {}]) await call(400, "mirrors", method, mine, body);
}
for (const method of ["POST", "PATCH", "PUT"]) {
  const base = method === "POST" ? config : { id };
  for (const invalid of [
    { alphaWallet: " " }, { alphaWallet: "bad" }, { alphaWallet: 42 }, { mode: "other" },
    { perTradeCapUsd: "10" }, { dailyCapUsd: -1 }, { userRatioPct: -1 }, { userRatioPct: 101 },
    { allowedChains: "bsc" }, { allowedChains: [null] }, { status: "invalid" },
  ]) await call(400, "mirrors", method, mine, { ...base, ...invalid });
  await call(400, "mirrors", method, mine, JSON.stringify({ ...base, dailyCapUsd: "overflow" }).replace('"overflow"', "1e400"));
}
for (const method of ["PATCH", "PUT", "DELETE"]) {
  for (const ids of ["id", [], [id, ""], [" "], [1]]) {
    await call(400, "mirrors", method, mine, { ids, status: "paused" });
  }
}
assert.deepEqual(rows.get("mirrors.json"), before);

const alphaWallet = "0x" + "f".repeat(40);
await call(200, "mirrors", "POST", theirs, { alphaWallet });
const a = { id: "a", alphaWallet: config.alphaWallet.toLowerCase() };
const b = { id: "b", alphaWallet };
const c = { id: "c", alphaWallet: "0x" + "3".repeat(40) };
rows.set("mirror-queue.json", [a, b, c]);
for (const headers of [{}, { "x-ops-secret": crypto.randomUUID() }]) {
  assert.deepEqual(await call(401, "mirror-queue", "GET", headers), { error: "Unauthorized" });
}
for (const [headers, queue] of [[mine, [a]], [theirs, [b]], [admin, [c, b, a]]]) {
  assert.deepEqual(await call(200, "mirror-queue", "GET", headers), { queue });
}
await call(200, "mirrors", "DELETE", mine, { userAddress: address, ids: [id] });
assert.deepEqual(await call(200, "mirror-queue", "GET", mine), { queue: [] });
const first = await call(200, "mirrors", "POST", mine, config);
const second = await call(200, "mirrors", "POST", mine, { alphaWallet: c.alphaWallet });
await call(400, "mirrors?ids=, ,", "DELETE", mine);
const ids = [first.mirror.id, second.mirror.id];
const deleted = await call(200, `mirrors?ids= ${ids[0]} ,, , ${ids[1]} ,`, "DELETE", mine);
assert.deepEqual(deleted.removed.sort(), ids.sort());
assert.deepEqual(deleted.notFound, []);
console.log("Route validation and mirror queue access tests passed");

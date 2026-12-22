import assert from "node:assert/strict";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, {
  buildHeliusWebhookPayload,
  parseCaps,
  parseSolana,
  solanaAddressSchema,
  solanaCapsSchema,
} from "./cloudflare-lowest-cost-keeper.js";

crypto.subtle.timingSafeEqual ??= timingSafeEqual;

const WSOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const ALPHA_1 = "14vsg9KkYcwJZNNGua6ZnvBVKe1oTkp3x9VdYiZVjnt";
const ALPHA_2 = "L1tER7PA3c7PaNEzGqiSGw4D2CmPeyv5w47vNdPJcxP";
const SOL_USER = "73f8rLRMfdSgYSdB4Fm68eP2Ro7yjJa1Dh3Hc6EGLr8g";

// 1. Solana base58 address validation
assert.ok(solanaAddressSchema.safeParse(ALPHA_1).success);
assert.ok(solanaAddressSchema.safeParse(USDC).success);
for (const bad of ["", "0x26a6dd9e44b1a095bf64f96dd1351c0b6ff37100", "short", "O0Il" + "1".repeat(36), "bad space " + "1".repeat(30)]) {
  assert.equal(solanaAddressSchema.safeParse(bad).success, false, `Expected invalid: ${bad}`);
}

// 2. Zod JSON cap validation & safe legacy cap parsing
assert.ok(solanaCapsSchema.safeParse({ perTrade: 100, dailyMax: 500, slippageBps: 100 }).success);
assert.ok(solanaCapsSchema.safeParse({ perTrade: "100000000", slippageBps: 50 }).success);
assert.equal(solanaCapsSchema.safeParse({ perTrade: -5 }).success, false);
assert.equal(solanaCapsSchema.safeParse({ slippageBps: 9000 }).success, false);
assert.equal(solanaCapsSchema.safeParse({ unknownField: 1 }).success, false);

assert.deepEqual(parseCaps("{perTrade:100}"), { perTrade: 100 });
assert.deepEqual(parseCaps('{"perTrade":250,"slippageBps":75}'), { perTrade: 250, slippageBps: 75 });
assert.deepEqual(parseCaps("not valid json {{{"), {});
assert.deepEqual(parseCaps(null), {});

// 3. Helius Enhanced SWAP payload parsing (events.swap, tokenTransfers, nativeTransfers)
const heliusNativeToToken = {
  type: "SWAP",
  feePayer: ALPHA_1,
  signature: "5RealHeliusSigNativeToUsdc1111111111111111111111111111111111",
  timestamp: 1790000000,
  events: {
    swap: {
      nativeInput: { account: ALPHA_1, amount: "250000000" },
      tokenOutputs: [{
        userAccount: ALPHA_1,
        mint: USDC,
        rawTokenAmount: { tokenAmount: "15000000", decimals: 6 }
      }]
    }
  }
};
const parsedNative = parseSolana(heliusNativeToToken);
assert.equal(parsedNative.wallet, ALPHA_1);
assert.equal(parsedNative.tokenIn, WSOL);
assert.equal(parsedNative.tokenOut, USDC);
assert.equal(parsedNative.amountIn, "250000000");
assert.equal(parsedNative.amountOut, "15000000");

const heliusTokenToNative = {
  type: "SWAP",
  feePayer: ALPHA_1,
  signature: "5RealHeliusSigUsdcToNative2222222222222222222222222222222222",
  timestamp: 1790000010,
  tokenTransfers: [{
    fromUserAccount: ALPHA_1,
    toUserAccount: "PoolAccount11111111111111111111111111111111",
    mint: USDC,
    tokenAmount: 12.5,
    decimals: 6
  }],
  nativeTransfers: [{
    fromUserAccount: "PoolAccount11111111111111111111111111111111",
    toUserAccount: ALPHA_1,
    amount: 200000000
  }]
};
const parsedTokenToSol = parseSolana(heliusTokenToNative);
assert.equal(parsedTokenToSol.tokenIn, USDC);
assert.equal(parsedTokenToSol.amountIn, "12500000");
assert.equal(parsedTokenToSol.tokenOut, WSOL);
assert.equal(parsedTokenToSol.amountOut, "200000000");

// 4. Webhook sync payload formatting
const builtPayload = buildHeliusWebhookPayload(
  [ALPHA_2, ALPHA_1, ALPHA_1, "not-a-solana-address"],
  { webhookURL: "https://alphamirror.trade/solana-webhook", transactionTypes: ["SWAP"], webhookType: "enhanced", authHeader: "secret-hdr" },
  {}
);
assert.deepEqual(builtPayload, {
  webhookURL: "https://alphamirror.trade/solana-webhook",
  transactionTypes: ["SWAP"],
  accountAddresses: [ALPHA_1, ALPHA_2],
  webhookType: "enhanced",
  authHeader: "secret-hdr"
});

// 5. Full E2E flow against in-memory SQLite: /solana-mirrors CRUD -> Helius sync -> /solana-webhook -> /pending-mirrors -> /ops/helius-sync
const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
// Insert a legacy malformed-caps row to prove webhook processing never crashes
db.prepare("INSERT INTO user_mirrors (user_id, alpha_wallet, chain, active, caps) VALUES ('legacy-u', ?, 'solana', 1, '{perTrade:100}')").run(ALPHA_1);

const env = {
  HELIUS_API_KEY: randomUUID(),
  HELIUS_WEBHOOK_AUTH: randomUUID(),
  HELIUS_WEBHOOK_ID: "971e2e77-8061-40a2-8042-458bdef630fd",
  SESSION_SECRET: randomUUID(),
  OPS_ADMIN_SECRET: randomUUID(),
  DB: {
    prepare(sql) {
      const stmt = db.prepare(sql);
      return {
        run: () => stmt.run(),
        all: () => ({ results: stmt.all() }),
        bind: (...args) => ({
          run: () => stmt.run(...args),
          all: () => ({ results: stmt.all(...args) })
        })
      };
    }
  }
};

const heliusCalls = [];
globalThis.fetch = async (url, options = {}) => {
  heliusCalls.push({ url, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : null });
  if ((options.method || "GET") === "GET") {
    return Response.json({
      webhookID: env.HELIUS_WEBHOOK_ID,
      webhookURL: "https://alphamirror.trade/solana-webhook",
      transactionTypes: ["SWAP"],
      webhookType: "enhanced",
      authHeader: env.HELIUS_WEBHOOK_AUTH,
      accountAddresses: []
    });
  }
  return Response.json({ webhookID: env.HELIUS_WEBHOOK_ID, accountAddresses: JSON.parse(options.body).accountAddresses });
};

function makeSession(sub, chain = "solana") {
  const exp = Math.floor(Date.now() / 1000) + 86400;
  const payload = Buffer.from(JSON.stringify({ sub, chain, iat: exp - 86400, exp })).toString("base64url");
  return payload + "." + createHmac("sha256", env.SESSION_SECRET).update(payload).digest("base64url");
}
const authHeaders = { Authorization: "Bearer " + makeSession(SOL_USER, "solana") };

const req = (path, method = "GET", body, headers = {}) =>
  worker.fetch(new Request("https://alphamirror.trade" + path, {
    method,
    headers: body !== undefined ? { "Content-Type": "application/json", ...headers } : headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  }), env);

// Unauthenticated rejected
assert.equal((await req("/solana-mirrors")).status, 401);
// Invalid address rejected
assert.equal((await req("/solana-mirrors", "POST", { alphaWallet: "bad-addr" }, authHeaders)).status, 400);

// Create Solana mirror -> triggers Helius sync
const createRes = await req("/solana-mirrors", "POST", {
  alphaWallet: ALPHA_1,
  caps: { perTrade: 100000000, dailyMax: 500000000, slippageBps: 75 }
}, authHeaders);
assert.equal(createRes.status, 201);
const created = await createRes.json();
assert.equal(created.mirror.alphaWallet, ALPHA_1);
assert.equal(created.mirror.caps.slippageBps, 75);
assert.equal(created.webhookSync.synced, true);
assert.equal(created.webhookSync.accountCount, 1);

const lastPut = heliusCalls.filter(c => c.method === "PUT").at(-1);
assert.deepEqual(lastPut.body.accountAddresses, [ALPHA_1]);
assert.equal(lastPut.body.authHeader, env.HELIUS_WEBHOOK_AUTH);

// List Solana mirrors
const listRes = await req("/solana-mirrors", "GET", undefined, authHeaders);
assert.equal(listRes.status, 200);
assert.equal((await listRes.json()).mirrors.length, 1);

// Receive Helius enhanced swap webhook -> creates pending_solana_mirrors for SOL_USER (capped to 100000000) & legacy-u (capped to 100, no crash!)
const whRes = await req("/solana-webhook", "POST", [heliusNativeToToken], { Authorization: env.HELIUS_WEBHOOK_AUTH });
assert.equal(whRes.status, 200);

// Check /pending-mirrors returns mints, scaled amount, and slippage_bps
const pendRes = await req("/pending-mirrors", "GET", undefined, authHeaders);
assert.equal(pendRes.status, 200);
const { pending } = await pendRes.json();
assert.equal(pending.length, 1);
assert.equal(pending[0].token_in, WSOL);
assert.equal(pending[0].token_out, USDC);
assert.equal(pending[0].amount_in, "100000000");
assert.equal(pending[0].slippage_bps, 75);

// Pause & Delete Solana mirror -> re-syncs Helius webhook
const patchRes = await req("/solana-mirrors", "PATCH", { id: created.mirror.id, active: false }, authHeaders);
assert.equal(patchRes.status, 200);
assert.equal((await patchRes.json()).mirror.active, false);

const delRes = await req(`/solana-mirrors?id=${created.mirror.id}`, "DELETE", undefined, authHeaders);
assert.equal(delRes.status, 200);
assert.equal((await delRes.json()).deleted, true);

// Ops reconcile endpoint auth checks
assert.equal((await req("/ops/helius-sync", "POST")).status, 401);
const opsDirect = await req("/ops/helius-sync", "POST", undefined, { "x-ops-secret": env.OPS_ADMIN_SECRET });
assert.equal(opsDirect.status, 200);
assert.equal((await opsDirect.json()).synced, true);

const ts = String(Math.floor(Date.now() / 1000));
const sig = createHmac("sha256", env.SESSION_SECRET).update(`helius-sync:${ts}`).digest("base64url");
const opsHmac = await req("/ops/helius-sync", "POST", undefined, { "x-ops-internal-ts": ts, "x-ops-internal-sig": sig });
assert.equal(opsHmac.status, 200);
assert.equal((await opsHmac.json()).synced, true);

// Expired HMAC rejected
const oldTs = String(Math.floor(Date.now() / 1000) - 120);
const oldSig = createHmac("sha256", env.SESSION_SECRET).update(`helius-sync:${oldTs}`).digest("base64url");
assert.equal((await req("/ops/helius-sync", "POST", undefined, { "x-ops-internal-ts": oldTs, "x-ops-internal-sig": oldSig })).status, 401);

db.close();
console.log("Solana E2E checks passed");

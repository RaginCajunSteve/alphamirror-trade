import assert from "node:assert/strict";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, {
  HELIUS_SENDER_TIP_ACCOUNTS,
  appendSenderTipInstruction,
  buildHeliusWebhookPayload,
  patchComputeUnitLimit,
  readComputeUnitLimit,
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


const site = "https://alphamirror.trade";

// 5. Z2 RPC fallback & primary selection on /solana-rpc
{
  const rpcCalls = [];
  globalThis.fetch = async (url) => {
    rpcCalls.push(url);
    if (url.startsWith("https://mainnet.helius-rpc.com/")) {
      return new Response("upstream down", { status: 503 });
    }
    if (url.startsWith("https://mainnet.global.z2.helius-rpc.com/")) {
      return Response.json({ jsonrpc: "2.0", id: 1, result: 333000000 });
    }
    return new Response("unexpected", { status: 500 });
  };
  const z2FallbackEnv = { ...env, HELIUS_ENABLE_Z2_FALLBACK: "true" };
  const rpcRes = await worker.fetch(new Request(site + "/solana-rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: site },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }),
  }), z2FallbackEnv);
  assert.equal(rpcRes.status, 200);
  assert.equal((await rpcRes.json()).result, 333000000);
  assert.equal(rpcCalls.length, 2);
  assert.ok(rpcCalls[0].startsWith("https://mainnet.helius-rpc.com/"));
  assert.ok(rpcCalls[1].startsWith("https://mainnet.global.z2.helius-rpc.com/"));

  rpcCalls.length = 0;
  const z2PrimaryEnv = { ...env, HELIUS_PREFER_Z2: "true" };
  const rpcZ2 = await worker.fetch(new Request(site + "/solana-rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: site },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }),
  }), z2PrimaryEnv);
  assert.equal(rpcZ2.status, 200);
  assert.ok(rpcCalls[0].startsWith("https://mainnet.global.z2.helius-rpc.com/"));
}

// 6. /solana-priority-fee (Helius getPriorityFeeEstimate + safe cap + fallback)
{
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    assert.equal(body.method, "getPriorityFeeEstimate");
    return Response.json({
      jsonrpc: "2.0",
      id: "am-1",
      result: { priorityFeeLevels: { low: 500, medium: 25000, high: 250000, veryHigh: 99999999 } },
    });
  };
  const pfRes = await req("/solana-priority-fee?level=veryHigh", "GET", undefined, { Origin: site });
  assert.equal(pfRes.status, 200);
  const pf = await pfRes.json();
  assert.equal(pf.recommendedMicroLamports, 2000000);
  assert.equal(pf.capped, true);
  assert.equal(pf.fallback, false);

  globalThis.fetch = async () => new Response("fail", { status: 502 });
  const pfFallback = await (await req("/solana-priority-fee", "POST", { priorityLevel: "high" }, { Origin: site })).json();
  assert.equal(pfFallback.fallback, true);
  assert.equal(pfFallback.recommendedMicroLamports, 150000);
}

// 7. /solana-wallet (Wallet API + Enhanced Tx SWAP, plus DAS fallback)
{
  assert.equal((await req("/solana-wallet?address=not-valid", "GET", undefined, { Origin: site })).status, 400);

  globalThis.fetch = async (url) => {
    if (url.includes("/v1/wallet/")) {
      return Response.json({
        balances: [
          { mint: "So11111111111111111111111111111111111111111", symbol: "SOL", name: "Solana", balance: 4.25, decimals: 9, usdValue: 637.5, pricePerToken: 150 },
          { mint: USDC, symbol: "USDC", name: "USD Coin", balance: 250, decimals: 6, usdValue: 250, pricePerToken: 1 },
        ],
      });
    }
    if (url.includes("/v1/parsed-events/transaction-history")) {
      return Response.json({
        data: [{
          signature: heliusNativeToToken.signature,
          parserStatus: "OK",
          parsed: {
            blockTime: 1790000000,
            fee: 5000,
            feePayer: ALPHA_1,
            transactionStatus: "OK",
            decodedError: null,
            summary: {
              type: "swap",
              description: "Swapped SOL for USDC via Jupiter",
              parsedData: {
                type: "swap",
                protocol: "jupiter",
                in_amount: "250000000",
                actual_out_amount: "15000000",
                input_mint: WSOL,
                output_mint: USDC,
              },
            },
          },
        }],
      });
    }
    return new Response("unexpected", { status: 404 });
  };
  const wRes = await req(`/solana-wallet?address=${ALPHA_1}`, "GET", undefined, { Origin: site });
  assert.equal(wRes.status, 200);
  const w = await wRes.json();
  assert.equal(w.source, "wallet-api");
  assert.equal(w.solBalance, 4.25);
  assert.equal(w.totalUsdValue, 887.5);
  assert.equal(w.tokens.length, 1);
  assert.equal(w.tokens[0].symbol, "USDC");
  assert.equal(w.recentSwaps.length, 1);
  assert.equal(w.recentSwaps[0].tokenOut, USDC);

  globalThis.fetch = async (url, opts) => {
    if (url.includes("/v1/wallet/")) return new Response("err", { status: 500 });
    if (url.includes("/v1/parsed-events/transaction-history")) throw new Error("timeout");
    const body = JSON.parse(opts.body);
    assert.equal(body.method, "getAssetsByOwner");
    return Response.json({
      jsonrpc: "2.0",
      id: "am-1",
      result: {
        nativeBalance: { lamports: 2000000000, total_price: 300 },
        items: [{ id: USDC, token_info: { symbol: "USDC", balance: 50000000, decimals: 6, price_info: { total_price: 50, price_per_token: 1 } } }],
      },
    });
  };
  const dasRes = await req(`/solana-wallet?address=${ALPHA_1}`, "GET", undefined, { Origin: site });
  assert.equal(dasRes.status, 200);
  const dw = await dasRes.json();
  assert.equal(dw.source, "das");
  assert.equal(dw.solBalance, 2);
  assert.equal(dw.tokens[0].balance, 50);
  assert.equal(dw.swapsUnavailable, true);
}

// 8. /solana-swap (non-custodial unsigned tx: Jupiter, DFlow, and auto fallback)
{
  assert.equal((await req("/solana-swap", "POST", { inputMint: WSOL, outputMint: WSOL, amount: "1000", userPublicKey: SOL_USER }, { Origin: site })).status, 400);
  assert.equal((await req("/solana-swap", "POST", { inputMint: WSOL, outputMint: USDC, amount: "1000", action: "build" }, { Origin: site })).status, 400);

  globalThis.fetch = async (url, opts) => {
    if (url.startsWith("https://lite-api.jup.ag/ultra/v1/shield")) {
      return Response.json({ warnings: { [WSOL]: [], [USDC]: [{ type: "HAS_FREEZE_AUTHORITY", message: "Freeze", severity: "warning" }] } });
    }
    if (url.includes("helius-rpc.com")) {
      return Response.json({ jsonrpc: "2.0", id: "am-1", result: { priorityFeeLevels: { low: 5000, medium: 20000, high: 100000, veryHigh: 300000 } } });
    }
    if (url.startsWith("https://lite-api.jup.ag/swap/v1/quote")) {
      return Response.json({ inputMint: WSOL, outputMint: USDC, inAmount: "10000000", outAmount: "1500000", otherAmountThreshold: "1485000", priceImpactPct: "0.01" });
    }
    if (url.startsWith("https://lite-api.jup.ag/swap/v1/swap")) {
      const payload = JSON.parse(opts.body);
      assert.equal(payload.userPublicKey, SOL_USER);
      return Response.json({ swapTransaction: "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAA==", lastValidBlockHeight: 12345 });
    }
    if (url.startsWith("https://dev-quote-api.dflow.net/order")) {
      return Response.json({ inputMint: WSOL, outputMint: USDC, inAmount: "10000000", outAmount: "1505000", minOutAmount: "1490000", priceImpactPct: "0", transaction: "AQDFlowUnsignedTxBase64==" });
    }
    return new Response("unexpected", { status: 404 });
  };

  const jupSwap = await req("/solana-swap", "POST", {
    inputMint: WSOL, outputMint: USDC, amount: "10000000", slippageBps: 50, userPublicKey: SOL_USER, provider: "jupiter", priorityLevel: "high", action: "build",
  }, { Origin: site });
  assert.equal(jupSwap.status, 200);
  const jupData = await jupSwap.json();
  assert.equal(jupData.provider, "jupiter");
  assert.ok(jupData.swapTransaction.length > 10);
  assert.equal(jupData.priorityFee.recommendedMicroLamports, 100000);

  const dflowSwap = await req("/solana-swap", "POST", {
    inputMint: WSOL, outputMint: USDC, amount: "10000000", slippageBps: 50, userPublicKey: SOL_USER, provider: "dflow", action: "build",
  }, { Origin: site });
  assert.equal(dflowSwap.status, 200);
  const dflowData = await dflowSwap.json();
  assert.equal(dflowData.provider, "dflow");
  assert.equal(dflowData.swapTransaction, "AQDFlowUnsignedTxBase64==");

  globalThis.fetch = async (url, opts) => {
    if (url.startsWith("https://lite-api.jup.ag/ultra/v1/shield")) return Response.json({ warnings: {} });
    if (url.includes("helius-rpc.com")) return Response.json({ jsonrpc: "2.0", result: { priorityFeeLevels: { medium: 20000 } } });
    if (url.includes("lite-api.jup.ag")) return new Response("down", { status: 503 });
    if (url.startsWith("https://quote-api.dflow.net/order")) {
      assert.equal(opts.headers["x-api-key"], "test-dflow-prod-key");
      return Response.json({ inputMint: WSOL, outputMint: USDC, inAmount: "10000000", outAmount: "1505000", transaction: "AQDFlowFallbackTx==" });
    }
    return new Response("unexpected", { status: 404 });
  };
  // Without DFLOW_API_KEY, auto mode does NOT silently fall back to rate-limited dev endpoint
  const autoNoKey = await req("/solana-swap", "POST", {
    inputMint: WSOL, outputMint: USDC, amount: "10000000", userPublicKey: SOL_USER, provider: "auto", action: "build",
  }, { Origin: site });
  assert.equal(autoNoKey.status, 502);

  // With DFLOW_API_KEY, auto mode falls back to production DFlow Trade API
  const autoWithKey = await worker.fetch(new Request(site + "/solana-swap", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: site },
    body: JSON.stringify({ inputMint: WSOL, outputMint: USDC, amount: "10000000", userPublicKey: SOL_USER, provider: "auto", action: "build" }),
  }), { ...env, DFLOW_API_KEY: "test-dflow-prod-key" });
  assert.equal(autoWithKey.status, 200);
  const autoData = await autoWithKey.json();
  assert.equal(autoData.provider, "dflow");
  assert.equal(autoData.fallbackFrom, "jupiter");
}

// 9. /solana-send (Helius Sender /fast + automatic RPC fallback + signature status GET)
{
  const fakeSigned = "A".repeat(80);
  const fakeSig = "5Rea1He1iusSigBroadcast11111111111111111111111111111111111111111111111";

  globalThis.fetch = async (url) => {
    assert.ok(url.startsWith("https://beta.helius-rpc.com/fast?"));
    assert.ok(url.includes("swqos_only=true"));
    return Response.json({ jsonrpc: "2.0", id: "am-sender-1", result: fakeSig });
  };
  const sendOk = await req("/solana-send", "POST", { signedTransaction: fakeSigned, useSender: true, swqosOnly: true }, { Origin: site });
  assert.equal(sendOk.status, 200);
  const sendOkData = await sendOk.json();
  assert.equal(sendOkData.signature, fakeSig);
  assert.equal(sendOkData.route, "helius-sender");

  globalThis.fetch = async (url) => {
    if (url.startsWith("https://beta.helius-rpc.com/fast")) {
      return Response.json({ jsonrpc: "2.0", error: { code: -32000, message: "Missing tip transfer for " + env.HELIUS_API_KEY } });
    }
    assert.ok(url.startsWith("https://mainnet.helius-rpc.com/"));
    return Response.json({ jsonrpc: "2.0", id: "am-1", result: fakeSig });
  };
  const sendFb = await req("/solana-send", "POST", { signedTransaction: fakeSigned }, { Origin: site });
  assert.equal(sendFb.status, 200);
  const sendFbText = await sendFb.text();
  assert.ok(!sendFbText.includes(env.HELIUS_API_KEY));
  const sendFbData = JSON.parse(sendFbText);
  assert.equal(sendFbData.signature, fakeSig);
  assert.equal(sendFbData.route, "helius-rpc");
  assert.equal(sendFbData.senderFallbackReason, "Sender fallback triggered");

  globalThis.fetch = async () => Response.json({
    jsonrpc: "2.0",
    id: "am-1",
    result: { value: [{ confirmationStatus: "confirmed", err: null, slot: 333000123 }] },
  });
  const stRes = await req(`/solana-send?signature=${fakeSig}`, "GET", undefined, { Origin: site });
  assert.equal(stRes.status, 200);
  const stData = await stRes.json();
  assert.equal(stData.confirmationStatus, "confirmed");
  assert.equal(stData.slot, 333000123);
}

// 10. 429 Retry-After backoff on /solana-rpc
{
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return new Response("rate limited", { status: 429, headers: { "Retry-After": "0.15" } });
    return Response.json({ jsonrpc: "2.0", id: 1, result: 444000000 });
  };
  const r429 = await worker.fetch(new Request(site + "/solana-rpc", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: site },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlot" }),
  }), env);
  assert.equal(r429.status, 200);
  assert.equal((await r429.json()).result, 444000000);
  assert.equal(calls, 2);
}

// 11. Opt-in Wallet Labels & Funding (?includeLabels=1)
{
  globalThis.fetch = async (url) => {
    if (url.includes("/balances")) return Response.json({ balances: [] });
    if (url.includes("/parsed-events/transaction-history")) return Response.json({ data: [] });
    if (url.includes("/identity")) return Response.json({ name: "Test Fund", category: "fund", type: "entity", tags: ["whale"] });
    if (url.includes("/funded-by")) return Response.json({ funder: ALPHA_2, funderName: "Coinbase", funderType: "exchange", amount: 5.5, symbol: "SOL", date: "2026-01-01T00:00:00Z" });
    return new Response("unexpected", { status: 404 });
  };
  const lblRes = await req(`/solana-wallet?address=${ALPHA_1}&includeLabels=1`, "GET", undefined, { Origin: site });
  assert.equal(lblRes.status, 200);
  const lbl = await lblRes.json();
  assert.equal(lbl.identity.name, "Test Fund");
  assert.equal(lbl.fundedBy.funderName, "Coinbase");
}

// 12. Sender tip injection & CU limit patching on a minimal Solana legacy tx
assert.equal(HELIUS_SENDER_TIP_ACCOUNTS.length, 10);
{
  // Minimal valid legacy tx: 1 sig (64 zero bytes) + header (1,0,0) + 1 account key (32 bytes) + blockhash (32 bytes) + 0 ix
  const raw = new Uint8Array(1 + 64 + 3 + 1 + 32 + 32 + 1);
  raw[0] = 1; // 1 signature
  raw[65] = 1; // numRequiredSignatures
  raw[68] = 1; // 1 static account key
  raw[69] = 7; // non-zero fee payer pubkey byte
  const minTx = Buffer.from(raw).toString("base64");
  const tipped = appendSenderTipInstruction(minTx, HELIUS_SENDER_TIP_ACCOUNTS[0], 5000);
  const patched = patchComputeUnitLimit(tipped, 150000);
  assert.equal(readComputeUnitLimit(patched), 150000);
}

db.close();
console.log("Solana E2E checks passed");

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

const rows = new Map();
globalThis.testEnv = {
  DATA_KV: {
    get: async (name) => (rows.has(name) ? structuredClone(rows.get(name)) : null),
    put: async (name, data) => rows.set(name, JSON.parse(data)),
  },
};
registerHooks({
  resolve(name, context, next) {
    if (name === "next/server") return next("next/server.js", context);
    if (name === "@opennextjs/cloudflare") {
      return { shortCircuit: true, url: "data:text/javascript,export function getCloudflareContext(){return {env:globalThis.testEnv}}" };
    }
    if (name.startsWith("@/")) {
      const bare = name.slice(2);
      const ext = /\.[mt]js$/.test(bare) ? "" : ".ts";
      return next(new URL("../" + bare + ext, import.meta.url).href, context);
    }
    if (name.startsWith(".") && context.parentURL?.startsWith(new URL("../lib/", import.meta.url).href)
        && !/\.[mt]js$|\.ts$/.test(name)) return next(name + ".ts", context);
    return next(name, context);
  },
});

// Live mainnet accounts/assets verified against Horizon on 2026-12-23.
const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const ACTIVE_TRADER = "GDR5SCMWBJV6DQ5ZW3U5T5ARX5WE32EP4MHBBUJY22WPQV44B26DSRHS";
const USDC_SAC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const VALID_XRPL = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";
const VALID_TRON = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const VALID_SOL = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const VALID_EVM = "0x1111111111111111111111111111111111111111";

function flipLast(addr) {
  const last = addr.at(-1);
  return addr.slice(0, -1) + (last === "A" ? "B" : "A");
}

const { NextRequest } = await import("next/server");

test("Stellar StrKey validation checks base32, length, version byte and CRC16 checksum", async () => {
  const v = await import("../lib/validation.ts");
  const s = await import("../lib/stellar.ts");
  assert.equal(v.isStellarAddress(USDC_ISSUER), true);
  assert.equal(v.isStellarAddress(ACTIVE_TRADER), true);
  assert.equal(v.isStellarAddress(" " + ACTIVE_TRADER + " "), true);
  // Bad checksum, wrong case, wrong length, contract and muxed prefixes are rejected as accounts.
  assert.equal(v.isStellarAddress(flipLast(ACTIVE_TRADER)), false);
  assert.equal(v.isStellarAddress(ACTIVE_TRADER.toLowerCase()), false);
  assert.equal(v.isStellarAddress(ACTIVE_TRADER.slice(0, 55)), false);
  assert.equal(v.isStellarAddress(USDC_SAC), false);
  assert.equal(s.isStellarContractId(USDC_SAC), true);
  assert.equal(s.decodeStellarStrKey(USDC_SAC)?.kind, "contract");
  assert.equal(s.crc16Xmodem(new TextEncoder().encode("123456789")), 0x31c3);
});

test("Stellar addresses do not collide with EVM, XRPL, TRON or Solana detection", async () => {
  const v = await import("../lib/validation.ts");
  assert.equal(v.isSolanaAddress(ACTIVE_TRADER), false);
  assert.equal(v.isXrplAddress(ACTIVE_TRADER), false);
  assert.equal(v.isTronAddress(ACTIVE_TRADER), false);
  assert.equal(v.detectAddressChain(ACTIVE_TRADER), "stellar");
  assert.equal(v.detectAddressChain(VALID_EVM), "evm");
  assert.equal(v.detectAddressChain(VALID_XRPL), "xrpl");
  assert.equal(v.detectAddressChain(VALID_TRON), "tron");
  assert.equal(v.detectAddressChain(VALID_SOL), "solana");
  assert.equal(v.detectAddressChain("not-an-address"), null);
  for (const a of [ACTIVE_TRADER, VALID_EVM, VALID_XRPL, VALID_TRON, VALID_SOL]) {
    assert.equal(v.ALPHA_WALLET_RE.test(a), true, a);
  }
});

test("Stellar chain config: label, watch list, endpoints and env overrides", async () => {
  const seed = await import("../lib/seed-data.ts");
  const net = await import("../lib/network-config.ts");
  const s = await import("../lib/stellar.ts");
  assert.equal(seed.chainLabels.stellar, "Stellar");
  assert.ok(net.WATCH_CHAINS.includes("stellar"));
  assert.ok(!net.KEEPER_WATCH_CHAINS.includes("stellar"));
  const prevH = process.env.STELLAR_HORIZON_URL;
  const prevR = process.env.STELLAR_SOROBAN_RPC_URL;
  delete process.env.STELLAR_HORIZON_URL;
  delete process.env.STELLAR_SOROBAN_RPC_URL;
  assert.equal(s.stellarHorizonUrl(), "https://horizon.stellar.org");
  assert.equal(s.stellarSorobanRpcUrl(), "https://mainnet.sorobanrpc.com");
  process.env.STELLAR_HORIZON_URL = "https://horizon.example.test/";
  process.env.STELLAR_SOROBAN_RPC_URL = "https://rpc.example.test";
  assert.equal(s.stellarHorizonUrl(), "https://horizon.example.test");
  assert.equal(s.stellarSorobanRpcUrl(), "https://rpc.example.test");
  if (prevH === undefined) delete process.env.STELLAR_HORIZON_URL; else process.env.STELLAR_HORIZON_URL = prevH;
  if (prevR === undefined) delete process.env.STELLAR_SOROBAN_RPC_URL; else process.env.STELLAR_SOROBAN_RPC_URL = prevR;
  assert.equal(s.stellarAccountExplorerUrl(ACTIVE_TRADER), "https://stellar.expert/explorer/public/account/" + ACTIVE_TRADER);
  assert.equal(s.STELLAR_USDC.issuer, USDC_ISSUER);
});

test("Horizon account, payment and trade parsing", async () => {
  const s = await import("../lib/stellar.ts");
  const balances = s.parseStellarBalances([
    { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER, balance: "12.5000000", limit: "922337203685.4775807", is_authorized: true },
    { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: ACTIVE_TRADER, balance: "99.0000000" },
    { asset_type: "native", balance: "100.0100053", selling_liabilities: "1.0000000" },
    { asset_type: "liquidity_pool_shares", liquidity_pool_id: "ab", balance: "3.0000000" },
  ]);
  assert.equal(balances[0].isNative, true);
  assert.equal(balances[0].balance, 100.0100053);
  const circle = balances.find((b) => b.issuer === USDC_ISSUER);
  assert.equal(circle.canonical, "USDC");
  assert.equal(balances.find((b) => b.issuer === ACTIVE_TRADER).canonical, null);
  assert.equal(balances.find((b) => b.isPoolShare).code, "Pool share");

  // 2 base reserves + 5 subentries = 3.5 XLM.
  assert.equal(s.stellarMinimumBalanceXlm({ subentry_count: 5 }), 3.5);
  assert.equal(s.stroopsToXlm(10_000_000), 1);

  const payments = s.parseStellarPayments([
    { id: "1", type: "payment", from: "GX", to: ACTIVE_TRADER, amount: "5.0000000", asset_type: "native", transaction_hash: "aa", created_at: "2026-12-24T00:00:00Z" },
    { id: "2", type: "path_payment_strict_send", from: ACTIVE_TRADER, to: "GY", amount: "23.4338824", asset_type: "credit_alphanum4", asset_code: "EURZ", source_amount: "25.1300000", source_asset_type: "credit_alphanum4", source_asset_code: "USDZ", transaction_hash: "bb" },
    { id: "3", type: "create_account", funder: "GZ", account: ACTIVE_TRADER, starting_balance: "2.0000000" },
    { id: "4", type: "payment", from: "GQ", to: ACTIVE_TRADER, amount: "1", asset_type: "native", transaction_successful: false },
    { id: "5", type: "manage_sell_offer" },
  ], ACTIVE_TRADER);
  assert.equal(payments.length, 3);
  assert.equal(payments[0].direction, "IN");
  assert.equal(payments[0].asset, "XLM");
  assert.equal(payments[0].counterparty, "GX");
  assert.equal(payments[1].direction, "OUT");
  assert.equal(payments[1].isSwap, true);
  assert.equal(payments[1].sourceAsset, "USDZ");
  assert.equal(payments[1].asset, "EURZ");
  assert.equal(payments[2].amount, 2);

  const trades = s.parseStellarTrades([
    // Account is the taker (base) and base_is_seller=false: base bought base asset from counterparty.
    { id: "t1", trade_type: "orderbook", base_account: ACTIVE_TRADER, base_amount: "7.57", base_asset_type: "credit_alphanum4", base_asset_code: "USDZ", base_is_seller: false, counter_account: "GC", counter_amount: "7.06", counter_asset_type: "credit_alphanum4", counter_asset_code: "EURZ" },
    // Account is the maker (counter): directions flip.
    { id: "t2", trade_type: "orderbook", base_account: "GC", base_amount: "10", base_asset_type: "native", base_is_seller: true, counter_account: ACTIVE_TRADER, counter_amount: "2", counter_asset_type: "credit_alphanum4", counter_asset_code: "USDC" },
    { id: "t3", trade_type: "liquidity_pool", base_account: ACTIVE_TRADER, base_amount: "1", base_asset_type: "native", counter_amount: "0.1", counter_asset_type: "credit_alphanum4", counter_asset_code: "USDC", counter_liquidity_pool_id: "pool1" },
    { id: "t4", trade_type: "orderbook", base_account: "GA", base_amount: "1", counter_account: "GB", counter_amount: "1" },
  ], ACTIVE_TRADER);
  assert.equal(trades.length, 3);
  assert.deepEqual([trades[0].soldAsset, trades[0].boughtAsset, trades[0].role], ["EURZ", "USDZ", "taker"]);
  assert.deepEqual([trades[1].soldAsset, trades[1].boughtAsset, trades[1].role], ["USDC", "XLM", "maker"]);
  assert.equal(trades[2].venue, "Liquidity pool");
});

test("Stellar wallet snapshot uses Horizon and tolerates an unfunded account", async () => {
  const s = await import("../lib/stellar.ts");
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const u = String(url);
    if (u.includes("/payments")) {
      return new Response(JSON.stringify({ _embedded: { records: [
        { id: "1", type: "payment", from: ACTIVE_TRADER, to: "GX", amount: "1.0", asset_type: "native", transaction_hash: "cc" },
      ] } }), { status: 200 });
    }
    if (u.includes("/trades")) return new Response("unavailable", { status: 503 });
    return new Response(JSON.stringify({
      account_id: ACTIVE_TRADER, subentry_count: 5, home_domain: "example.com",
      balances: [
        { asset_type: "native", balance: "100.0100053", selling_liabilities: "0.0000000" },
        { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_ISSUER, balance: "0.3239815" },
      ],
    }), { status: 200 });
  };
  const snap = await s.fetchStellarWalletSnapshot(ACTIVE_TRADER, { fetchImpl });
  assert.equal(snap.exists, true);
  assert.equal(snap.chain, "stellar");
  assert.equal(snap.xlmBalance, 100.0100053);
  assert.equal(snap.minimumBalanceXlm, 3.5);
  assert.ok(Math.abs(snap.xlmAvailable - (100.0100053 - 3.5)) < 1e-9);
  assert.equal(snap.trustlineCount, 1);
  assert.equal(snap.payments.length, 1);
  assert.equal(snap.payments[0].direction, "OUT");
  assert.equal(snap.trades.length, 0);
  assert.equal(snap.warnings.length, 1);
  assert.ok(calls.every((c) => c.startsWith("https://horizon.stellar.org/accounts/")));

  const missing = await s.fetchStellarWalletSnapshot(ACTIVE_TRADER, {
    fetchImpl: async () => new Response("{}", { status: 404 }),
  });
  assert.equal(missing.exists, false);

  await assert.rejects(
    s.fetchStellarWalletSnapshot(ACTIVE_TRADER, { fetchImpl: async () => new Response("{}", { status: 500 }) }),
    (err) => err.status === 500,
  );
});

test("/api/stellar-wallet rejects invalid addresses and serves Horizon data", async () => {
  const route = await import("../app/api/stellar-wallet/route.ts");
  const bad = await route.GET(new NextRequest("https://alphamirror.trade/api/stellar-wallet?address=" + flipLast(ACTIVE_TRADER)));
  assert.equal(bad.status, 400);
  const tron = await route.GET(new NextRequest("https://alphamirror.trade/api/stellar-wallet?address=" + VALID_TRON));
  assert.equal(tron.status, 400);

  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/payments") || u.includes("/trades")) {
      return new Response(JSON.stringify({ _embedded: { records: [] } }), { status: 200 });
    }
    return new Response(JSON.stringify({ subentry_count: 0, balances: [{ asset_type: "native", balance: "5.0" }] }), { status: 200 });
  };
  try {
    rows.clear();
    const ok = await route.GET(new NextRequest("https://alphamirror.trade/api/stellar-wallet?address=" + USDC_ISSUER));
    assert.equal(ok.status, 200);
    const json = await ok.json();
    assert.equal(json.chain, "stellar");
    assert.equal(json.xlmBalance, 5);
    assert.equal(json.minimumBalanceXlm, 1);
  } finally {
    globalThis.fetch = original;
  }
});

test("POST /api/mirrors saves Stellar paper mirrors and rejects live Stellar mirrors", async () => {
  process.env.SESSION_SECRET = "stellar-test-" + crypto.randomUUID();
  const auth = await import("../lib/wallet-auth.ts");
  const route = await import("../app/api/mirrors/route.ts");
  const user = "0x" + "d4".repeat(20);
  const token = await auth.createSessionToken(user, "evm", process.env.SESSION_SECRET);
  const post = (body) => route.POST(new Request("https://alphamirror.trade/api/mirrors", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: "am_session=" + token },
    body: JSON.stringify(body),
  }));

  const ok = await post({ alphaWallet: ACTIVE_TRADER, chain: "stellar", mode: "paper" });
  assert.equal(ok.status, 200, await ok.clone().text());
  const saved = (await ok.json()).mirror;
  assert.deepEqual(saved.allowedChains, ["stellar"]);
  assert.equal(saved.mode, "paper");

  const live = await post({ alphaWallet: ACTIVE_TRADER, chain: "stellar", mode: "live" });
  assert.equal(live.status, 400);

  const wrongChain = await post({ alphaWallet: ACTIVE_TRADER, chain: "xrpl", mode: "paper" });
  assert.equal(wrongChain.status, 400);

  const badChecksum = await post({ alphaWallet: flipLast(ACTIVE_TRADER), mode: "paper" });
  assert.equal(badChecksum.status, 400);

  const evmAsStellar = await post({ alphaWallet: VALID_EVM, chain: "stellar", mode: "paper" });
  assert.equal(evmAsStellar.status, 400);
});

// --- Horizon trades retry + smaller trades page (follow-up) ---
const TRADES_WARNING = "Recent SDEX / liquidity-pool trades could not be loaded from Horizon.";

function accountResponse() {
  return new Response(JSON.stringify({ subentry_count: 1, balances: [{ asset_type: "native", balance: "10.0" }] }), { status: 200 });
}
function tradesResponse(n) {
  const records = Array.from({ length: n }, (_, i) => ({
    id: "t" + i, trade_type: "orderbook", ledger_close_time: "2026-12-24T01:00:00Z",
    base_account: ACTIVE_TRADER, base_amount: "1", base_asset_type: "native", base_is_seller: true,
    counter_account: "GC", counter_amount: "0.1", counter_asset_type: "credit_alphanum4", counter_asset_code: "USDC",
  }));
  return new Response(JSON.stringify({ _embedded: { records } }), { status: 200 });
}

test("Stellar trades request uses the smaller page limit (10) while payments keep 25", async () => {
  const s = await import("../lib/stellar.ts");
  assert.equal(s.STELLAR_TRADES_PAGE_LIMIT, 10);
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes("/trades")) return tradesResponse(10);
    if (String(url).includes("/payments")) return new Response(JSON.stringify({ _embedded: { records: [] } }), { status: 200 });
    return accountResponse();
  };
  const snap = await s.fetchStellarWalletSnapshot(ACTIVE_TRADER, { fetchImpl });
  assert.equal(snap.tradeCountObserved, 10);
  assert.ok(calls.some((u) => u.includes("/trades?order=desc&limit=10")), calls.join("\n"));
  assert.ok(calls.some((u) => u.includes("/payments?order=desc&limit=25")), calls.join("\n"));
  assert.ok(!calls.some((u) => u.includes("/trades?order=desc&limit=25")));
});

for (const kind of ["5xx", "timeout"]) {
  test(`Stellar trades retry once and succeed on the second attempt after a ${kind} failure`, async () => {
    const s = await import("../lib/stellar.ts");
    let tradeCalls = 0;
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.includes("/trades")) {
        tradeCalls++;
        if (tradeCalls === 1) {
          if (kind === "5xx") return new Response("unavailable", { status: 503 });
          return await new Promise((_, reject) => {
            init.signal.addEventListener("abort", () => {
              const e = new Error("aborted");
              e.name = "AbortError";
              reject(e);
            });
          });
        }
        return tradesResponse(3);
      }
      if (u.includes("/payments")) return new Response(JSON.stringify({ _embedded: { records: [] } }), { status: 200 });
      return accountResponse();
    };
    const snap = await s.fetchStellarWalletSnapshot(ACTIVE_TRADER, { fetchImpl, timeoutMs: kind === "timeout" ? 50 : 8000 });
    assert.equal(tradeCalls, 2);
    assert.equal(snap.tradeCountObserved, 3);
    assert.deepEqual(snap.warnings, []);
  });
}

test("Stellar trades retry is exhausted after two failures and falls back to the warning", async () => {
  const s = await import("../lib/stellar.ts");
  let tradeCalls = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("/trades")) {
      tradeCalls++;
      return new Response("unavailable", { status: tradeCalls === 1 ? 503 : 500 });
    }
    if (u.includes("/payments")) return new Response(JSON.stringify({ _embedded: { records: [] } }), { status: 200 });
    return accountResponse();
  };
  const snap = await s.fetchStellarWalletSnapshot(ACTIVE_TRADER, { fetchImpl });
  assert.equal(tradeCalls, 2);
  assert.equal(snap.exists, true);
  assert.deepEqual(snap.trades, []);
  assert.deepEqual(snap.warnings, [TRADES_WARNING]);
});

test("Stellar trades do not retry non-transient Horizon errors", async () => {
  const s = await import("../lib/stellar.ts");
  let tradeCalls = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("/trades")) {
      tradeCalls++;
      return new Response("bad", { status: 400 });
    }
    if (u.includes("/payments")) return new Response(JSON.stringify({ _embedded: { records: [] } }), { status: 200 });
    return accountResponse();
  };
  const snap = await s.fetchStellarWalletSnapshot(ACTIVE_TRADER, { fetchImpl });
  assert.equal(tradeCalls, 1);
  assert.deepEqual(snap.warnings, [TRADES_WARNING]);
});

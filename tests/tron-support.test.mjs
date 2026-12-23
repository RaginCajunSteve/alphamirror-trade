import test from "node:test";
import assert from "node:assert/strict";

const VALID_USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const VALID_WTRX = "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR";
const VALID_EVM = "0x1111111111111111111111111111111111111111";
const VALID_XRPL = "rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe";
const VALID_SOL = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";

test("TRON address validation & disambiguation from Solana/XRPL/EVM", async () => {
  const validation = await import("../lib/validation.ts");
  assert.equal(validation.isTronAddress(VALID_USDT), true);
  assert.equal(validation.isTronAddress(VALID_WTRX), true);
  assert.equal(validation.isTronAddress(VALID_EVM), false);
  assert.equal(validation.isTronAddress(VALID_XRPL), false);
  assert.equal(validation.isTronAddress(VALID_SOL), false);
  assert.equal(validation.isTronAddress("TShort"), false);
  assert.equal(validation.isSolanaAddress(VALID_USDT), false);
  assert.equal(validation.isSolanaAddress(VALID_SOL), true);
  assert.equal(validation.ALPHA_WALLET_RE.test(VALID_USDT), true);
});

test("TRON Base58Check to 20-byte ABI hex and SunSwap getAmountsOut encoding/decoding", async () => {
  const tron = await import("../lib/tron.ts");
  assert.equal(tron.tronBase58ToAbiHex20(VALID_USDT), "a614f803b6fd780986a42c78ec9c7f77e6ded13c");
  assert.equal(tron.tronBase58ToAbiHex20(VALID_WTRX), "891cdb91d149f23b1a45d9c5ca78a88d0cb44c18");
  assert.equal(tron.tronBase58ToAbiHex20(VALID_EVM), null);

  const param = tron.encodeGetAmountsOutParam(BigInt(100_000_000), [VALID_WTRX, VALID_USDT]);
  assert.equal(param.length, 64 * 5);
  assert.ok(param.endsWith("000000000000000000000000a614f803b6fd780986a42c78ec9c7f77e6ded13c"));

  const fakeResult =
    "0000000000000000000000000000000000000000000000000000000000000020" +
    "0000000000000000000000000000000000000000000000000000000000000002" +
    "0000000000000000000000000000000000000000000000000000000005f5e100" +
    "0000000000000000000000000000000000000000000000000000000001ae9863";
  const decoded = tron.decodeUint256ArrayHex(fakeResult);
  assert.deepEqual(decoded, [BigInt(100_000_000), BigInt(28_219_491)]);
  assert.equal(tron.formatBaseUnits(decoded[1], 6), "28.219491");
});

test("TronGrid 429 suspension parsing (Retry-After header or body)", async () => {
  const tron = await import("../lib/tron.ts");
  assert.equal(
    tron.parseTronGridSuspendMs(null, '{"Error":"The user exceeds the frequency limit(500), and the query server is suspended for 30 s"}'),
    30_000,
  );
  assert.equal(tron.parseTronGridSuspendMs("2", "suspended for 30 s"), 2000);
  assert.equal(tron.parseTronGridSuspendMs(null, "nope"), null);
});

test("TronGrid calls are paced one-at-a-time with trimmed TRON-PRO-API-KEY on every call", async () => {
  const tron = await import("../lib/tron.ts");
  tron.resetTronGridPacingForTests();
  const prevKey = process.env.TRONGRID_API_KEY;
  const prevFetch = globalThis.fetch;
  process.env.TRONGRID_API_KEY = "  test-key-placeholder  ";
  let inFlight = 0;
  let maxInFlight = 0;
  const starts = [];
  const keys = [];
  globalThis.fetch = async (url, init) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    starts.push(Date.now());
    keys.push([String(url), new Headers(init.headers).get("TRON-PRO-API-KEY")]);
    await new Promise((r) => setTimeout(r, 20));
    inFlight--;
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const results = await Promise.all([
      tron.tronApiFetch("/v1/accounts/T1"),
      tron.tronApiFetch("/wallet/getaccountresource", { method: "POST", body: {}, allowPublicNodeFallback: true }),
      tron.tronApiFetch("/v1/accounts/T1/transactions/trc20"),
      tron.tronApiFetch("/wallet/triggerconstantcontract", { method: "POST", body: {}, allowPublicNodeFallback: true }),
    ]);
    assert.deepEqual(results.map((r) => r.provider), ["trongrid", "trongrid", "trongrid", "trongrid"]);
    assert.equal(maxInFlight, 1);
    for (let i = 1; i < starts.length; i++) {
      assert.ok(starts[i] - starts[i - 1] >= tron.TRONGRID_MIN_SPACING_MS - 15, `gap ${starts[i] - starts[i - 1]}`);
    }
    assert.equal(keys.length, 4);
    for (const [url, key] of keys) {
      assert.ok(url.startsWith(tron.TRONGRID_BASE), url);
      assert.equal(key, "test-key-placeholder");
    }
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKey === undefined) delete process.env.TRONGRID_API_KEY;
    else process.env.TRONGRID_API_KEY = prevKey;
  }
});

test("TronGrid 30 s suspension falls back to PublicNode without retrying TronGrid", async () => {
  const tron = await import("../lib/tron.ts");
  tron.resetTronGridPacingForTests();
  const prevFetch = globalThis.fetch;
  let tronGridHits = 0;
  let publicNodeHits = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith(tron.TRONGRID_BASE)) {
      tronGridHits++;
      assert.equal(new Headers(init.headers).has("TRON-PRO-API-KEY"), Boolean(process.env.TRONGRID_API_KEY?.trim()));
      return new Response(
        '{"Error":"The user exceeds the frequency limit(500), and the query server is suspended for 30 s"}',
        { status: 429 },
      );
    }
    publicNodeHits++;
    assert.equal(new Headers(init.headers).has("TRON-PRO-API-KEY"), false);
    return new Response(JSON.stringify({ constant_result: ["00"] }), { status: 200 });
  };
  try {
    const t0 = Date.now();
    const a = await tron.tronApiFetch("/wallet/triggerconstantcontract", { method: "POST", body: {}, allowPublicNodeFallback: true });
    assert.equal(a.provider, "publicnode");
    assert.equal(tronGridHits, 1, "no retry into a 30 s suspension");
    assert.ok(tron.tronGridSuspendedForMs() > 20_000);
    // While suspended, later calls skip TronGrid entirely.
    const b = await tron.tronApiFetch("/wallet/getaccountresource", { method: "POST", body: {}, allowPublicNodeFallback: true });
    assert.equal(b.provider, "publicnode");
    assert.equal(tronGridHits, 1);
    assert.equal(publicNodeHits, 2);
    await assert.rejects(() => tron.tronApiFetch("/v1/accounts/T1"));
    assert.equal(tronGridHits, 1);
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    globalThis.fetch = prevFetch;
    tron.resetTronGridPacingForTests();
  }
});

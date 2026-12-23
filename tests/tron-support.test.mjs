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

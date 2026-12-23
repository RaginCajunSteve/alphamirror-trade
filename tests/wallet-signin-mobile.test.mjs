import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { privateKeyToAccount } from "viem/accounts";
import { verifyMessage } from "viem";

const client = readFileSync(new URL("../lib/wallet-auth-client.ts", import.meta.url), "utf8");
const gate = readFileSync(new URL("../components/WalletGate.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");

// Mirrors utf8ToHex in lib/wallet-auth-client.ts (client module cannot be imported by node directly).
const utf8ToHex = (message) =>
  "0x" + Array.from(new TextEncoder().encode(message), (b) => b.toString(16).padStart(2, "0")).join("");

test("hex-encoded personal_sign payload matches the UTF-8 message verified by the server", async () => {
  assert.match(client, /export function utf8ToHex/);
  assert.match(client, /method: "personal_sign", params: \[utf8ToHex\(message\), address\]/);
  const account = privateKeyToAccount("0x" + "11".repeat(32));
  const message = "Sign in to alphamirror.trade\nAddress: " + account.address +
    "\nChain: evm\nNonce: abc\nIssued At: 2026-12-23T00:00:00.000Z\nExpires At: 2026-12-23T00:05:00.000Z — ünïcode";
  const hex = utf8ToHex(message);
  assert.equal(Buffer.from(hex.slice(2), "hex").toString("utf8"), message);
  // A wallet signing the hex payload as raw bytes == signing the string (EIP-191 personal_sign).
  const sigRaw = await account.signMessage({ message: { raw: hex } });
  const sigStr = await account.signMessage({ message });
  assert.equal(sigRaw, sigStr);
  assert.equal(await verifyMessage({ address: account.address, message, signature: sigRaw }), true);
});

test("wallet sign-in cannot hang: timeouts, injected signing, phases and cancel", () => {
  assert.match(client, /AUTH_FETCH_TIMEOUT_MS = 10_000/);
  assert.match(client, /WALLET_SIGN_TIMEOUT_MS = 45_000/);
  assert.match(client, /authFetch\("\/api\/auth\/session"/);
  assert.match(client, /authFetch\(`\/api\/auth\/nonce/);
  assert.match(client, /authFetch\("\/api\/auth\/verify"/);
  assert.match(client, /function cancel\(\)/);
  assert.match(client, /phase, error, signIn, cancel/);
  assert.match(client, /rejected in the wallet/);
});

test("WalletGate shows phase labels, a Cancel button, and one legal notice", () => {
  assert.match(gate, /Checking session…/);
  assert.match(gate, /Waiting for signature…/);
  assert.match(gate, /Verifying…/);
  assert.match(gate, /onClick=\{cancel\}/);
  assert.equal((gate.match(/<LegalNotice /g) || []).length, 1);
  assert.doesNotMatch(gate, /Checking wallet…/);
});

test("mobile layout guards against horizontal overflow", () => {
  assert.match(css, /overflow-x: clip/);
  assert.match(css, /text-size-adjust: 100%/);
});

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

// ---- MetaMask iOS reliability follow-up ----

const mod = await import("../lib/wallet-auth-client.ts");
const ADDR = "0x1A3Fb6EEbee78003d0140ebD4B46Fe0ebd22C45c";

test("nonce freshness window is min(half the 5-minute server TTL, 2 minutes) and bound to the wallet", () => {
  const server = readFileSync(new URL("../lib/wallet-auth.ts", import.meta.url), "utf8");
  assert.match(server, /expiresAt = issuedAt \+ 300_000/);
  const now = 1_000_000;
  const base = { address: ADDR, chain: "evm", message: "m", challengeToken: "t", fetchedAt: now, expiresAt: now + 300_000 };
  assert.equal(mod.isFreshNonce(base, ADDR, "evm", now + 119_000), true);
  assert.equal(mod.isFreshNonce(base, ADDR, "evm", now + 120_000), false);
  assert.equal(mod.isFreshNonce(base, ADDR.toLowerCase(), "evm", now + 1), true);
  assert.equal(mod.isFreshNonce(base, "0x" + "22".repeat(20), "evm", now + 1), false);
  assert.equal(mod.isFreshNonce(base, ADDR, "solana", now + 1), false);
  assert.equal(mod.isFreshNonce({ ...base, expiresAt: now + 60_000 }, ADDR, "evm", now + 1_000), false);
  assert.equal(mod.isFreshNonce(null, ADDR, "evm", now), false);
});

test("unauthorized/disconnected provider errors are detected, user rejections are not", () => {
  assert.equal(mod.isUnauthorizedProviderError({ code: 4100, message: "x" }), true);
  assert.equal(mod.isUnauthorizedProviderError(new Error("The requested account is not authorized")), true);
  assert.equal(mod.isUnauthorizedProviderError(new Error("Provider is disconnected")), true);
  assert.equal(mod.isUnauthorizedProviderError({ code: 4001, message: "User rejected" }), false);
  assert.equal(mod.isUnauthorizedProviderError(new Error("something else")), false);
});

test("signature timeout tells mobile users how to wake the wallet bridge", () => {
  assert.match(client, /refresh this tab/);
  assert.match(client, /disconnect and reconnect your wallet/);
});

test("tap path starts personal_sign before awaiting nonce or eth_accounts", () => {
  const signIn = client.slice(client.indexOf("async function signIn() {"));
  const early = signIn.indexOf('method: "personal_sign"');
  assert.ok(early > 0);
  assert.ok(early < signIn.indexOf("await"), "personal_sign call precedes the first await in signIn");
  assert.doesNotMatch(client, /method: "eth_accounts"/);
});

// Hook-level tests need a DOM; jsdom is optional so CI without it still runs the checks above.
let jsdom = null;
try { jsdom = await import("jsdom"); } catch {
  try { jsdom = await import("/tmp/jsdom-test/node_modules/jsdom/lib/api.js"); } catch { jsdom = null; }
}

async function withHook(opts, fn) {
  const { JSDOM } = jsdom;
  const dom = new JSDOM("<!doctype html><html><body><div id=root></div></body></html>", { url: "https://alphamirror.trade/dashboard" });
  for (const k of ["window", "document", "navigator", "localStorage", "HTMLElement", "Event", "CustomEvent", "DOMException", "MutationObserver", "getComputedStyle"]) {
    try { globalThis[k] = dom.window[k]; } catch {}
  }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const wagmi = await import("wagmi");
  const { mainnet } = await import("wagmi/chains");
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { act } = React;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let api;
  function Probe() { api = mod.useWalletAuth(ADDR); return null; }
  const calls = [];
  const fetches = [];
  let nonceCount = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    fetches.push(String(url).split("?")[0]);
    if (String(url).startsWith("/api/auth/session")) return new Response(JSON.stringify({ authenticated: false }), { status: 200 });
    if (String(url).startsWith("/api/auth/nonce")) {
      nonceCount++;
      return new Response(JSON.stringify({ message: "Sign in\\nNonce: " + nonceCount, challengeToken: "tok" + nonceCount, expiresAt: Date.now() + 300_000 }), { status: 200 });
    }
    if (String(url).startsWith("/api/auth/verify")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response("{}", { status: 404 });
  };
  let signCalls = 0;
  const signedMessages = [];
  window.ethereum = {
    isMetaMask: true,
    request: ({ method, params }) => {
      calls.push(method);
      if (method === "personal_sign") {
        signCalls++;
        signedMessages.push(params[0]);
        if (opts.mode === "4100" && signCalls === 1) return Promise.reject(Object.assign(new Error("Unauthorized"), { code: 4100 }));
        return Promise.resolve("0x" + "ab".repeat(65));
      }
      if (method === "eth_requestAccounts" || method === "eth_accounts") return Promise.resolve([ADDR]);
      if (method === "eth_chainId") return Promise.resolve("0x1");
      return Promise.resolve(null);
    },
  };
  const config = wagmi.createConfig({ chains: [mainnet], connectors: [], transports: { [mainnet.id]: wagmi.http() } });
  const root = createRoot(document.getElementById("root"));
  try {
    await act(async () => {
      root.render(React.createElement(wagmi.WagmiProvider, { config },
        React.createElement(QueryClientProvider, { client: new QueryClient() }, React.createElement(Probe))));
    });
    await act(async () => { await sleep(30); });
    await fn({ act, sleep, calls, fetches, signedMessages, getApi: () => api, nonceCount: () => nonceCount });
  } finally {
    await act(async () => { root.unmount(); });
    globalThis.fetch = realFetch;
  }
}

const skip = !jsdom && "jsdom not installed";

test("(a) prefetched nonce makes the tap call personal_sign synchronously, without eth_accounts or a new nonce fetch", { skip }, async () => {
  await withHook({}, async ({ act, sleep, calls, fetches, signedMessages, getApi }) => {
    assert.deepEqual(fetches, ["/api/auth/session", "/api/auth/nonce"], "nonce prefetched after session check");
    assert.deepEqual(calls, []);
    getApi().signIn();
    assert.deepEqual(calls, ["personal_sign"], "personal_sign issued before any await");
    assert.deepEqual(fetches, ["/api/auth/session", "/api/auth/nonce"], "no second nonce fetch before signing");
    assert.equal(signedMessages[0], mod.utf8ToHex("Sign in\\nNonce: 1"));
    await act(async () => { await sleep(60); });
    assert.equal(getApi().authenticated, true);
    assert.equal(calls.includes("eth_accounts"), false);
  });
});

test("(b) an expired prefetched nonce is not used; a fresh nonce is fetched before signing", { skip }, async () => {
  const realNow = Date.now;
  try {
    await withHook({}, async ({ act, sleep, calls, signedMessages, getApi, nonceCount }) => {
      assert.equal(nonceCount(), 1);
      Date.now = () => realNow() + 150_000;
      getApi().signIn();
      assert.deepEqual(calls, [], "stale challenge is not signed immediately");
      await act(async () => { await sleep(60); });
      assert.ok(nonceCount() >= 2, "fresh nonce fetched");
      assert.deepEqual(calls, ["personal_sign"]);
      assert.equal(signedMessages[0], mod.utf8ToHex("Sign in\\nNonce: 2"));
      assert.equal(getApi().authenticated, true);
    });
  } finally {
    Date.now = realNow;
  }
});

test("(b2) a consumed nonce is not reused: a fresh challenge is prefetched after sign-in", { skip }, async () => {
  await withHook({}, async ({ act, sleep, signedMessages, getApi, nonceCount }) => {
    getApi().signIn();
    await act(async () => { await sleep(60); });
    assert.equal(getApi().authenticated, true);
    assert.equal(nonceCount(), 2, "nonce refreshed in background after sign-in");
    assert.equal(signedMessages[0], mod.utf8ToHex("Sign in\\nNonce: 1"));
  });
});

test("(c) code 4100 re-syncs with eth_requestAccounts and succeeds on one personal_sign retry", { skip }, async () => {
  await withHook({ mode: "4100" }, async ({ act, sleep, calls, getApi }) => {
    getApi().signIn();
    assert.deepEqual(calls, ["personal_sign"]);
    await act(async () => { await sleep(60); });
    assert.deepEqual(calls, ["personal_sign", "eth_requestAccounts", "personal_sign"]);
    assert.equal(getApi().authenticated, true);
  });
});

test("WalletGate shows a Wallet connected badge and asks the user to sign the message", () => {
  assert.match(gate, /Wallet connected/);
  assert.match(gate, /Sign message to continue/);
  assert.doesNotMatch(gate, /Sign in with wallet/);
  assert.ok(gate.indexOf("Wallet connected") < gate.indexOf("{address}</p>"), "badge is above the address");
});

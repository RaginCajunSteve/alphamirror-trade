import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import * as tron from "../lib/tron.ts";
import { detectInAppWalletBrowser, detectMobile } from "../lib/wallet-picker.ts";

registerHooks({
  resolve(name, context, next) {
    if (name.startsWith("@/")) return next(new URL("../" + name.slice(2) + ".ts", import.meta.url).href, context);
    if (name === "./wagmi-config") return { shortCircuit: true, url: "data:text/javascript,export const WALLETCONNECT_PROJECT_ID = undefined" };
    if (name === "./tron" || name === "./validation") return next(name + ".ts", context);
    if (name === "@opennextjs/cloudflare") return { shortCircuit: true, url: "data:text/javascript,export const getCloudflareContext = () => ({env:{}})" };
    return next(name, context);
  },
});

const { POST: build } = await import("../app/api/tron-dex-build/route.ts");
const { POST: broadcast } = await import("../app/api/tron-dex-broadcast/route.ts");
const { connectTronWallet } = await import("../lib/tron-wallet-client.ts");
const owner = "TTURSzCLDgaD2nWC6dd3LinNFX8CN1wzsa";
const url = "https://alphamirror.trade/copy/" + owner + "?x=a&y=1#swap";
const router = tron.SUNSWAP_V2_ROUTER;
const { USDT, WTRX, JST } = tron.TRON_TOKENS;
const selectors = tron.SUNSWAP_SELECTORS;
const template = {
  ownerAddress: owner, contractAddress: router, functionSelector: selectors.trxIn,
  path: [WTRX.address, USDT.address], amountInBase: "10000000", amountOutMinBase: "100",
  deadline: Math.floor(Date.now() / 1000) + 600, callValueSun: "10000000", feeLimitSun: 100000000,
  requiresApproval: false, approvalToken: null,
};
const approval = {
  ...template, contractAddress: USDT.address, approvalToken: USDT.address, path: [...template.path].reverse(),
  functionSelector: selectors.approve, callValueSun: "0", requiresApproval: true,
};
const request = (data) => new Request(url, { method: "POST", body: JSON.stringify(data) });

test("injection wins, Safari gets WalletConnect and a deep link, TronLink avoids recursive links", () => {
  const mobile = detectMobile("iPhone Mobile Safari", false, 390);
  assert.equal(detectInAppWalletBrowser("iPhone TronLink", mobile, false), true);
  assert.equal(tron.selectTronConnectMode(true, mobile, true).mode, "injected");
  assert.deepEqual(tron.selectTronConnectMode(false, mobile, false), { mode: "walletconnect", showDeepLink: true });
  assert.equal(tron.selectTronConnectMode(false, mobile, true).showDeepLink, false);
  assert.equal(tron.selectTronConnectMode(false, false, false).showDeepLink, false);
});

test("TronLink open link preserves the whole URL", () => {
  const link = new URL(tron.buildTronLinkDeepLink(url));
  assert.equal(link.protocol, "tronlinkoutside:");
  assert.equal(link.hostname, "pull.activity");
  assert.deepEqual(JSON.parse(link.searchParams.get("param")), { url, action: "open", protocol: "tronlink", version: "1.0" });
});

test("exact ABI words for three swap paths and fixed-spender approval", () => {
  const word = (n) => BigInt(n).toString(16).padStart(64, "0");
  const addr = (a) => tron.tronBase58ToAbiHex20(a).padStart(64, "0");
  const tail = [addr(owner), word(template.deadline)];
  const amount = word(10000000);
  assert.equal(tron.encodeSunSwapParams(template, owner),
    [word(100), word(128), ...tail, word(2), addr(WTRX.address), addr(USDT.address)].join(""));
  for (const [selector, path] of [
    [selectors.trxOut, approval.path], [selectors.tokens, [...approval.path, JST.address]],
  ]) {
    assert.equal(tron.encodeSunSwapParams({ ...template, functionSelector: selector, path }, owner),
      [amount, word(100), word(160), ...tail, word(path.length), ...path.map(addr)].join(""));
  }
  assert.equal(tron.encodeSunSwapParams(approval, owner), addr(router) + amount);
});

test("build rejects arbitrary contracts, selectors, invalid amounts and unsafe overrides before RPC", async (t) => {
  const rpc = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected RPC"); });
  for (const bad of [
    { ownerAddress: "0x1234" }, { contractAddress: USDT.address }, { functionSelector: "transfer(address,uint256)" },
    { functionSelector: selectors.approve }, { ...approval, contractAddress: JST.address },
    { ...approval, approvalToken: owner, contractAddress: owner, path: [owner, WTRX.address] },
    { ...approval, amountInBase: String(2n ** 256n) }, { callValueSun: "1" }, { feeLimitSun: 200000000 },
    { deadline: 1 }, { path: [WTRX.address, "invalid"] },
  ]) assert.equal((await build(request({ ...template, ...bad }))).status, 400);
  assert.equal((await broadcast(request({ signature: [] }))).status, 400);
  assert.equal(rpc.mock.callCount(), 0);
});

test("build and signed relay share TronGrid pacing and fall back during suspension", async (t) => {
  tron.resetTronGridPacingForTests();
  t.after(tron.resetTronGridPacingForTests);
  const calls = [];
  const transaction = { txID: "a".repeat(64), raw_data: { contract: [{}] } };
  const signed = { ...transaction, signature: ["b".repeat(130)] };
  t.mock.method(globalThis, "fetch", async (endpoint, init) => {
    assert.equal(init.method, "POST");
    calls.push([endpoint, JSON.parse(init.body), Date.now()]);
    if (calls.length === 2) return new Response("", { status: 429, headers: { "Retry-After": "30" } });
    return Response.json(endpoint.endsWith("broadcasttransaction")
      ? { result: true, txid: transaction.txID } : { result: { result: true }, transaction });
  });
  assert.deepEqual(await (await build(request(template))).json(), { transaction });
  assert.equal((await build(request(approval))).status, 200);
  assert.deepEqual(await (await broadcast(request(signed))).json(), { txid: transaction.txID });
  assert.deepEqual(calls.map(([endpoint]) => endpoint), [
    tron.TRONGRID_BASE + "/wallet/triggersmartcontract", tron.TRONGRID_BASE + "/wallet/triggersmartcontract",
    tron.TRON_PUBLICNODE_BASE + "/wallet/triggersmartcontract", tron.TRON_PUBLICNODE_BASE + "/wallet/broadcasttransaction",
  ]);
  assert.ok(calls[1][2] - calls[0][2] >= tron.TRONGRID_MIN_SPACING_MS - 10);
  assert.equal(calls[0][1].call_value, 10000000);
  assert.equal(calls[2][1].parameter, tron.encodeSunSwapParams(approval, owner));
  assert.deepEqual(calls[3][1], signed);
});

test("tap starts pairing immediately and only signed output reaches broadcast", async (t) => {
  globalThis.window = {};
  t.after(() => { delete globalThis.window; });
  const steps = [];
  const adapter = {
    address: owner, connect() { steps.push("connect"); },
    async signTransaction(tx) { steps.push("sign"); return { ...tx, signed: true }; },
  };
  t.mock.method(globalThis, "fetch", async (path, init) => {
    steps.push(path);
    const body = JSON.parse(init.body);
    if (path.endsWith("build")) {
      assert.equal(body.ownerAddress, owner);
      return Response.json({ transaction: { unsigned: true } });
    }
    assert.equal(body.signed, true);
    return Response.json({ txid: "mock" });
  });
  const connecting = connectTronWallet(adapter);
  assert.deepEqual(steps, ["connect"]);
  assert.equal(await (await connecting).execute(template), "mock");
  assert.deepEqual(steps, ["connect", "/api/tron-dex-build", "sign", "/api/tron-dex-broadcast"]);
  window.tronWeb = { defaultAddress: { base58: owner } };
  assert.equal((await connectTronWallet(adapter)).mode, "injected");
  assert.equal(steps.length, 4);
});

test("browser-only adapter, inline session clarification and mobile header badge", () => {
  const src = (path) => readFileSync(path, "utf8");
  const panel = src("components/TronDirectDexPanel.tsx");
  const client = src("lib/tron-wallet-client.ts");
  assert.doesNotMatch(panel + client, /^import .*from ["']@tronweb3/m);
  assert.match(client, /typeof window === "undefined"[\s\S]+await import\("@tronweb3\/tronwallet-adapter-walletconnect"\)/);
  assert.match(client, /network: "Mainnet"/);
  assert.match(client, /projectId: WALLETCONNECT_PROJECT_ID/);
  assert.match(panel, /isConnected && !tronAddress &&[\s\S]+Header wallet is EVM-only/);
  assert.match(panel, /Connect TRON Wallet[\s\S]+role="status"[\s\S]+Open in TronLink App/);
  assert.match(panel, /tpl.requiresApproval[\s\S]+await signer.execute\(\{[\s\S]+SUNSWAP_SELECTORS.approve[\s\S]+await signer.execute\(tpl\)/);
  assert.match(src("components/WalletConnectButton.tsx"), /bg-accent" aria-hidden="true" \/>\s*<span className="(?![^"]*hidden)[^"]*">EVM<\/span>/);
});

test("injected TronLink builds the exact approval locally and stops on rejection", async (t) => {
  const calls = [];
  globalThis.window = {
    tronLink: {
      async request({ method }) { calls.push(method); return { code: 200 }; },
      tronWeb: {
        defaultAddress: { base58: owner },
        transactionBuilder: {
          async triggerSmartContract(...args) {
            calls.push(args);
            return { transaction: {} };
          },
        },
        trx: {
          async sign() { throw new Error("Declined"); },
          async sendRawTransaction() { assert.fail("cannot relay a rejected signature"); },
        },
      },
    },
  };
  t.after(() => { delete globalThis.window; });
  const signer = await connectTronWallet(null);
  await assert.rejects(signer.execute(approval), /Declined/);
  assert.deepEqual(calls, ["tron_requestAccounts", [
    USDT.address, selectors.approve, { feeLimit: 100000000, callValue: 0 },
    [{ type: "address", value: router }, { type: "uint256", value: approval.amountInBase }], owner,
  ]]);
});

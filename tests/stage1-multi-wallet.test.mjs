import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  buildEvmPickerOptions,
  detectInAppWalletBrowser,
  detectMobile,
  isDiscoveredInjected,
  safeWalletIcon,
} from "../lib/wallet-picker.ts";

const metaMask = { id: "metaMaskSDK", name: "MetaMask", type: "metaMask" };
const injected = { id: "injected", name: "Injected", type: "injected" };
const walletConnect = { id: "walletConnect", name: "WalletConnect", type: "walletConnect" };
const rabby = { id: "io.rabby", name: "Rabby Wallet", type: "injected", icon: "data:image/png;base64,AAAA" };
const coinbase = { id: "com.coinbase.wallet", name: "Coinbase Wallet", type: "injected", icon: "data:image/svg+xml;base64,BBBB" };
const okx = { id: "com.okex.wallet", name: "OKX Wallet", type: "injected" };
const mm6963 = { id: "io.metamask", name: "MetaMask", type: "injected", icon: "data:image/svg+xml,<svg/>" };

const desktop = { hasInjected: true, mobile: false, inAppBrowser: false };
const keys = (opts) => opts.map((o) => o.key);

test("lists every EIP-6963 wallet wagmi discovered with its own name and icon", () => {
  const opts = buildEvmPickerOptions({ connectors: [metaMask, injected, rabby, coinbase, okx, walletConnect], ...desktop });
  assert.deepEqual(keys(opts), ["discovered:io.rabby", "discovered:com.coinbase.wallet", "discovered:com.okex.wallet", "metamask", "walletConnect"]);
  assert.equal(opts[0].label, "Rabby Wallet");
  assert.equal(opts[0].icon, "data:image/png;base64,AAAA");
  assert.equal(opts[1].label, "Coinbase Wallet");
  assert.equal(opts[2].icon, undefined);
  // Generic Browser Wallet is hidden once real wallets are discovered.
  assert.ok(!opts.some((o) => o.kind === "injected"));
});

test("does not duplicate MetaMask when it is discovered over EIP-6963", () => {
  const opts = buildEvmPickerOptions({ connectors: [metaMask, injected, mm6963, rabby, walletConnect], ...desktop });
  assert.equal(opts.filter((o) => o.label === "MetaMask").length, 1);
  assert.equal(opts[0].key, "discovered:io.metamask");
  const dupes = buildEvmPickerOptions({ connectors: [metaMask, injected, rabby, rabby, walletConnect], ...desktop });
  assert.equal(dupes.filter((o) => o.key === "discovered:io.rabby").length, 1);
});

test("falls back to MetaMask and Browser Wallet when nothing is discovered", () => {
  const opts = buildEvmPickerOptions({ connectors: [metaMask, injected, walletConnect], ...desktop });
  assert.deepEqual(keys(opts), ["metamask", "injected", "walletConnect"]);
  const none = buildEvmPickerOptions({ connectors: [metaMask, injected, walletConnect], ...desktop, hasInjected: false });
  assert.deepEqual(keys(none), ["metamask", "walletConnect"]);
  assert.equal(none[0].hint, "Install extension");
});

test("explicit connectors are not treated as EIP-6963 discoveries", () => {
  assert.equal(isDiscoveredInjected(injected), false);
  assert.equal(isDiscoveredInjected(metaMask), false);
  assert.equal(isDiscoveredInjected(walletConnect), false);
  assert.equal(isDiscoveredInjected(rabby), true);
});

test("mobile outside an in-app wallet browser lists WalletConnect first", () => {
  const opts = buildEvmPickerOptions({
    connectors: [metaMask, injected, rabby, walletConnect],
    hasInjected: false,
    mobile: true,
    inAppBrowser: false,
  });
  assert.deepEqual(keys(opts), ["walletConnect", "discovered:io.rabby", "metamask"]);
  assert.equal(opts[0].hint, "Open your wallet app");
});

test("mobile inside an in-app wallet browser keeps injected wallets first", () => {
  const opts = buildEvmPickerOptions({
    connectors: [metaMask, injected, rabby, walletConnect],
    hasInjected: true,
    mobile: true,
    inAppBrowser: true,
  });
  assert.equal(opts.at(-1).key, "walletConnect");
  assert.equal(opts[0].key, "discovered:io.rabby");
});

test("mobile and in-app detection", () => {
  assert.equal(detectMobile("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)", false, 390), true);
  assert.equal(detectMobile("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari", true, 1024), true);
  assert.equal(detectMobile("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome", false, 1920), false);
  assert.equal(detectInAppWalletBrowser("Mozilla/5.0 MetaMaskMobile", false, false), true);
  assert.equal(detectInAppWalletBrowser("Mozilla/5.0 (Linux; Android 14) Chrome", true, true), true);
  assert.equal(detectInAppWalletBrowser("Mozilla/5.0 (Linux; Android 14) Chrome", true, false), false);
  assert.equal(detectInAppWalletBrowser("Mozilla/5.0 (Windows NT 10.0) Chrome", false, true), false);
});

test("wallet icons are limited to image data URIs and https URLs", () => {
  assert.equal(safeWalletIcon("data:image/svg+xml;base64,AAAA"), "data:image/svg+xml;base64,AAAA");
  assert.equal(safeWalletIcon("https://example.com/icon.png"), "https://example.com/icon.png");
  assert.equal(safeWalletIcon("javascript:alert(1)"), undefined);
  assert.equal(safeWalletIcon("http://example.com/icon.png"), undefined);
  assert.equal(safeWalletIcon(undefined), undefined);
});

test("wagmi config covers all 10 EVM watch chains and header dialog offers Solana", () => {
  const cfg = readFileSync(new URL("../lib/wagmi-config.ts", import.meta.url), "utf8");
  for (const chain of ["mainnet", "base", "arbitrum", "optimism", "polygon", "unichain", "linea", "bsc", "avalanche", "scroll"]) {
    assert.match(cfg, new RegExp(`\\b${chain}\\b`), `${chain} missing from wagmi config`);
    assert.match(cfg, new RegExp(`\\[${chain}\\.id\\]: http\\(`), `${chain} missing a transport`);
  }
  const header = readFileSync(new URL("../components/WalletConnectButton.tsx", import.meta.url), "utf8");
  assert.match(header, /<ConnectSolana \/>/);
  assert.doesNotMatch(header, /Connect Phantom, Solflare or Backpack from the Dashboard/);
});

test("only the TRON WalletConnect adapter is allowed alongside the existing wallet SDKs", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const tronAdapter = "@tronweb3/tronwallet-adapter-walletconnect";
  assert.ok(pkg.dependencies[tronAdapter]);
  const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })
    .filter((name) => name !== tronAdapter).join(" ");
  assert.doesNotMatch(deps, /appkit|reown|rainbowkit|privy|dynamic-labs|wallet-adapter/i);
});

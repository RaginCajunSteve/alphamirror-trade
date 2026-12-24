import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import {
  countWalletsByChain,
  filterLeaderboardWallets,
  leaderboardChainFilters,
  parseLeaderboardChainParam,
} from "../lib/leaderboard-view.ts";
import {
  isQuotableDecimalAmount,
  parseDecimalToBaseUnits,
  sanitizeDecimalAmountInput,
} from "../lib/tron.ts";
import { detectAddressChain } from "../lib/validation.ts";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("#30/#36 wallet picker waits until mount so SSR and the first client render match", () => {
  const picker = src("components/WalletConnectButton.tsx");
  const wagmi = src("lib/wagmi-config.ts");
  assert.match(wagmi, /typeof window !== "undefined"/);
  assert.match(wagmi, /walletConnect\(/);
  assert.match(picker, /const \[pickerReady, setPickerReady\] = useState\(false\)/);
  assert.match(picker, /if \(!pickerReady\)/);
  assert.match(picker, /data-wallet-picker="pending"/);
  assert.match(src("app/dashboard/page.tsx"), /<EvmWalletPicker \/>/);
  assert.match(src("components/MirrorConfigForm.tsx"), /<EvmWalletPicker \/>/);
});

test("#31 stellar and other zero-count chain chips stay visible with an empty state", () => {
  const wallets = [
    { address: "a", chainsActive: ["solana"] },
    { address: "b", chainsActive: ["base", "ethereum"] },
  ];
  const counts = countWalletsByChain(wallets);
  assert.equal(counts.get("stellar") ?? 0, 0);
  assert.equal(counts.get("solana"), 1);
  assert.deepEqual(
    leaderboardChainFilters().map((f) => f.key),
    ["all", "solana", "tron", "xrpl", "stellar", "base", "ethereum", "arbitrum", "polygon", "optimism", "bsc", "avalanche", "unichain", "linea", "scroll"],
  );
  assert.equal(parseLeaderboardChainParam("stellar"), "stellar");
  assert.equal(parseLeaderboardChainParam("BLAST"), "all");
  assert.deepEqual(filterLeaderboardWallets(wallets, "stellar"), []);
  assert.equal(filterLeaderboardWallets(wallets, "base").length, 1);

  const client = src("app/leaderboard/LeaderboardClient.tsx");
  assert.match(client, /leaderboardChainFilters\(\)/);
  assert.match(client, /No qualifying wallets for this chain/);
  assert.match(client, /chainCounts\.get\(f\.key\) \?\? 0/);
  assert.doesNotMatch(client, /\(chainCounts\.get\(f\.key\) \?\? 0\) > 0 \|\| f\.key === chainFilter/);
});

test("#32 homepage timestamp uses a hydration-safe local time component", () => {
  const home = src("app/page.tsx");
  const local = src("components/LocalTimestamp.tsx");
  assert.match(home, /<LocalTimestamp iso=\{stats\.scoredAt\} \/>/);
  assert.doesNotMatch(home, /new Date\(stats\.scoredAt\)\.toLocaleString\(\)/);
  assert.match(local, /timeZone: "UTC"/);
  assert.match(local, /date\.toLocaleString\(\)/);
  assert.match(src("components/IndexerBadge.tsx"), /new Date\(scoredAt\)\.toLocaleString\(\)/);
});

test("#33 invalid wallet and copy routes are real 404s, not streamed soft 404s", () => {
  assert.equal(detectAddressChain("invalid"), null);
  assert.equal(detectAddressChain("rZZZZZZZZZZZZZZZZZZZZZZZZZ"), null);
  assert.equal(detectAddressChain("0x0000000000000000000000000000000000000000"), "evm");
  assert.equal(existsSync(new URL("../app/wallet/[address]/loading.tsx", import.meta.url)), false);
  assert.equal(existsSync(new URL("../app/copy/[address]/loading.tsx", import.meta.url)), false);
  assert.match(src("app/wallet/[address]/page.tsx"), /if \(!detectAddressChain\(address\) \|\| isBurnAddress\(address\) \|\| address\.trim\(\)\.toLowerCase\(\) === "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"\) notFound\(\)/);
  assert.match(src("app/copy/[address]/page.tsx"), /if \(!detectAddressChain\(address\) \|\| isUncopyableAddress\(address\)\) notFound\(\)/);
  assert.match(src("app/wallet/[address]/page.tsx"), /if \(!pageData\) notFound\(\)/);
  assert.match(src("app/copy/[address]/page.tsx"), /if \(!wallet\) notFound\(\)/);
});

test("#34 footer, view-tx, and support close controls meet the 24px touch target", () => {
  assert.match(src("components/Footer.tsx"), /inline-flex min-h-6 min-w-6 items-center/);
  assert.match(src("components/WalletTransferHistory.tsx"), /inline-flex min-h-6 min-w-6 items-center/);
  assert.match(src("components/StellarWalletView.tsx"), /inline-flex min-h-6 min-w-6 items-center/);
  assert.match(src("components/TronWalletView.tsx"), /inline-flex min-h-6 min-w-6 items-center/);
  assert.match(src("components/SupportChatPanel.tsx"), /inline-flex min-h-6 min-w-6 items-center justify-center/);
});

test("#35 TRON amount input keeps decimals and rejects non-numeric quote values", () => {
  assert.equal(sanitizeDecimalAmountInput("abc"), "");
  assert.equal(sanitizeDecimalAmountInput("<script>alert(1)</script>"), "1");
  assert.equal(sanitizeDecimalAmountInput("12.3.4"), "12.34");
  assert.equal(sanitizeDecimalAmountInput("100.50"), "100.50");
  assert.equal(sanitizeDecimalAmountInput("1."), "1.");
  assert.equal(sanitizeDecimalAmountInput("9".repeat(40)).length, 32);
  assert.equal(isQuotableDecimalAmount("100"), true);
  assert.equal(isQuotableDecimalAmount("1."), true);
  assert.equal(isQuotableDecimalAmount("0"), false);
  assert.equal(isQuotableDecimalAmount("abc"), false);
  assert.equal(parseDecimalToBaseUnits("100.5", 6), 100500000n);
  assert.equal(parseDecimalToBaseUnits("abc", 6), null);

  const panel = src("components/TronDirectDexPanel.tsx");
  assert.match(panel, /sanitizeDecimalAmountInput/);
  assert.match(panel, /isQuotableDecimalAmount/);
  assert.match(panel, /maxLength=\{32\}/);
  assert.doesNotMatch(panel, /amountIn: amountIn\.trim\(\) \|\| "100"/);
});

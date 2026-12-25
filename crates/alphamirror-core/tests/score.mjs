// Regenerate with node crates/alphamirror-core/tests/score.mjs.
import { writeFileSync } from "node:fs";
import {
  transferUsdEstimate, scoreTransfers, inferChains, scoreWalletAllWindows,
} from "../../../workers/indexer/score-wallet.mjs";

const address = "0xAbC";
const now = 1740000000;
const tx = (daysAgo, value, direction, overrides = {}) => ({
  timeStamp: String(now - daysAgo * 86400),
  value: String(value), tokenDecimal: 0, tokenSymbol: "USDC", chain: "base",
  [direction]: "0xabc", ...overrides,
});
const estimates = [
  ...["0b1001", "0o11", "0X" + "F".repeat(64), "0x20000000000001", "0x20000000000003", "0x800000000000040001"].map(value => ({ value, tokenDecimal: 0, tokenSymbol: "DAI" })),
  {}, { value: "-1", tokenSymbol: "ETH" },
  { tokenSymbol: "wEtH", value: "1000000000000000000" },
  { tokenSymbol: "btc", value: "1000000", tokenDecimal: "8" },
  { tokenSymbol: "ETH", value: "1000000000", chain: "solana" },
  { tokenSymbol: "SOL", value: "1000000000", chain: "solana", priceUsd: "125.5" },
  { contractAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", value: "2000000", tokenDecimal: 6, chain: "solana" },
  { contractAddress: "0x176211869ca2b568f2a7d4ee941e073a821ee1ff", value: "2500000", tokenDecimal: 6 },
  { contractAddress: "0xCBB7C0000AB88B473B1F5AFD9EF808440EED33BF", value: "100000000", tokenDecimal: 8 },
  { contractAddress: "0xe5d7c2a44ffddf6b295a15c148167daaaf5cf34f", value: "330000000000000000" },
  { contractAddress: "0x06efdbff2a14a7c8e15944d869061ffcD156d9c0", value: "1000000000000000000" },
  { tokenSymbol: "usdc.e", value: "5000000000000000000000000000000000000000", priceUsd: "bad" },
  { tokenSymbol: "DAI", value: "0x20", tokenDecimal: "0", priceUsd: -1 },
  { tokenSymbol: "USDT", value: 10, tokenDecimal: 0, priceUsd: 1.03 },
];
const groups = [
  [],
  [tx(20, 1, "to", { tokenSymbol: "unknown", chain: "" })],
  [tx(31, 8, "to"), tx(30, 9, "from")],
  [
    tx(1, 30, "from"), tx(180, 50, "to"), tx(90, 90, "from"),
    tx(181, 7, "to", { chain: "polygon" }), tx(30, 10, "to"),
    tx(20, 15, "to", { tokenSymbol: "usdc", chain: "ethereum" }),
    tx(15, 12, "from"), tx(12, 60, "from"),
    tx(10, 1000, "to", {contractAddress: "0xaA", chain: "ethereum"}),
    tx(8, 50, "from", { contractAddress: "0xAA" }),
    tx(2, 5, "to"), tx(2, 5, "from"), tx(1, 8, "to"), tx(1, 16, "from"),
  ],
  [
    tx(5, 9, "to", { from: address }), tx(5, 20, "from"),
    tx(4, 3, "to", { to: "elsewhere" }), tx(4, 9, "from", {chain: "bsc"}),
    tx(0, 80001, "to", { tokenDecimal: 4 }), tx(0, 8, "from"),
    tx(-1, 9, "from", { timeStamp: now + 86400 }),
  ],
];
const originalNow = Date.now;
Date.now = () => now * 1000;
try {
  const fixtures = {
    address, now,
    estimates: estimates.map(input => ({input, usd: transferUsdEstimate(input)})),
    groups: groups.map(transfers => ({
      transfers, chains: inferChains(transfers), single: scoreTransfers(address, transfers, 30, now),
      all: scoreWalletAllWindows(address, transfers),
    })),
  };
  writeFileSync(new URL("score.json", import.meta.url), JSON.stringify(fixtures, null, 2) + "\n");
} finally {
  Date.now = originalNow;
}

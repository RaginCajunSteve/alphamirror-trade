/**
 * Zero, burn, and low precompile addresses are never traders. They show up in
 * ERC-20 Transfer logs (mints from 0x0, burns to 0xdead) and were being ranked
 * as elite wallets. Shared by discovery, the leaderboard indexer, and the site.
 */

export const BURN_ADDRESSES = new Set([
  "0x0000000000000000000000000000000000000000",
  "0x000000000000000000000000000000000000dead",
  // 0x...0001 - 0x...000f: Ethereum precompiles, also common burn targets.
  ...Array.from({ length: 15 }, (_, i) => "0x" + (i + 1).toString(16).padStart(40, "0")),
]);

const EVM_RE = /^0x[0-9a-fA-F]{40}$/;

/** True for the zero address, 0x...dead, or 0x...0001-0x...000f (case-insensitive). */
export function isBurnAddress(address) {
  if (typeof address !== "string") return false;
  const lower = address.trim().toLowerCase();
  if (!EVM_RE.test(lower)) return false;
  return BURN_ADDRESSES.has(lower);
}

/** True when a row (candidate or elite wallet) belongs to a burn address. */
export function isBurnRow(row) {
  return Boolean(row) && isBurnAddress(row.address);
}

/** Drop burn-address rows from a candidate or elite wallet list. */
export function stripBurnRows(rows = []) {
  return (Array.isArray(rows) ? rows : []).filter((row) => !isBurnRow(row));
}

/** Drop burn-address wallets from a leaderboard-elite.json store (wallets + every window). */
export function stripBurnEliteStore(store) {
  if (!store || typeof store !== "object") return store;
  const byWindow = {};
  for (const [window, rows] of Object.entries(store.byWindow ?? {})) {
    byWindow[window] = stripBurnRows(rows);
  }
  return { ...store, byWindow, wallets: stripBurnRows(store.wallets) };
}

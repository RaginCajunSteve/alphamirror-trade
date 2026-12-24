/**
 * Address-format helpers with no schema-library dependency, so client components
 * (e.g. the leaderboard table) can validate addresses without shipping zod.
 * The implementations mirror lib/validation.ts, which stays unchanged so plain Node test runs
 * that import it without extension resolution keep working. tests/latency-quick-wins.test.mjs
 * checks that both modules behave identically.
 */
export const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const XRPL_ADDRESS_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
export const TRON_ADDRESS_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
/** Stellar StrKey (SEP-23) decoding with CRC16-XModem checksum (kept import-free for plain node --test runs). */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Stellar version bytes: value << 3. */
export const STRKEY_VERSION = {
  ed25519PublicKey: 6 << 3, // 'G'
  contract: 2 << 3, // 'C'
  muxedAccount: 12 << 3, // 'M'
};

export function base32Decode(input) {
  if (!input || /[^A-Z2-7]/.test(input)) return null;
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of input) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  // Leftover bits must be zero padding.
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return null;
  return Uint8Array.from(out);
}

export function crc16Xmodem(bytes) {
  let crc = 0x0000;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0xffff;
}

/** Decode a Stellar StrKey and verify version byte + CRC16 checksum. */
export function decodeStellarStrKey(input) {
  const s = input.trim();
  const decoded = base32Decode(s);
  if (!decoded || decoded.length < 3) return null;
  const version = decoded[0];
  const payload = decoded.subarray(0, decoded.length - 2);
  const checksum = decoded[decoded.length - 2] | (decoded[decoded.length - 1] << 8);
  if (crc16Xmodem(payload) !== checksum) return null;
  if (version === STRKEY_VERSION.ed25519PublicKey && decoded.length === 35 && s.length === 56 && s[0] === "G") {
    return { kind: "account", bytes: payload.subarray(1) };
  }
  if (version === STRKEY_VERSION.contract && decoded.length === 35 && s.length === 56 && s[0] === "C") {
    return { kind: "contract", bytes: payload.subarray(1) };
  }
  if (version === STRKEY_VERSION.muxedAccount && decoded.length === 43 && s.length === 69 && s[0] === "M") {
    return { kind: "muxed", bytes: payload.subarray(1) };
  }
  return null;
}

/** Classic Stellar account (G..., 56 chars, valid CRC16). */
export function isStellarAccountId(address) {
  return decodeStellarStrKey(address)?.kind === "account";
}

export function isStellarContractId(address) {
  return decodeStellarStrKey(address)?.kind === "contract";
}

export function isStellarMuxedAddress(address) {
  return decodeStellarStrKey(address)?.kind === "muxed";
}

export const STELLAR_ADDRESS_RE = /^G[A-Z2-7]{55}$/;
export const ALPHA_WALLET_RE = /^(?:0x[0-9a-fA-F]{40}|r[1-9A-HJ-NP-Za-km-z]{24,34}|T[1-9A-HJ-NP-Za-km-z]{33}|G[A-Z2-7]{55}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;

export function isXrplAddress(address) {
  return XRPL_ADDRESS_RE.test(address.trim());
}

export function isTronAddress(address) {
  return TRON_ADDRESS_RE.test(address.trim());
}

export function isSolanaAddress(address) {
  const trimmed = address.trim();
  return SOLANA_ADDRESS_RE.test(trimmed) && !XRPL_ADDRESS_RE.test(trimmed) && !TRON_ADDRESS_RE.test(trimmed);
}

/** Stellar classic account: G..., 56-char StrKey with a valid CRC16-XModem checksum. */
export function isStellarAddress(address) {
  const trimmed = address.trim();
  return STELLAR_ADDRESS_RE.test(trimmed) && isStellarAccountId(trimmed);
}

/** Detect which chain an alpha-wallet address belongs to (null when unrecognized). */
export function detectAddressChain(address) {
  const trimmed = address.trim();
  if (EVM_ADDRESS_RE.test(trimmed)) return "evm";
  if (isXrplAddress(trimmed)) return "xrpl";
  if (isTronAddress(trimmed)) return "tron";
  if (isStellarAddress(trimmed)) return "stellar";
  if (isSolanaAddress(trimmed)) return "solana";
  return null;
}

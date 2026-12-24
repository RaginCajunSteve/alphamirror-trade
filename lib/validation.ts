import { z } from "zod";
import type { Chain } from "./types";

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
} as const;

export function base32Decode(input: string): Uint8Array | null {
  if (!input || /[^A-Z2-7]/.test(input)) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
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

export function crc16Xmodem(bytes: Uint8Array): number {
  let crc = 0x0000;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0xffff;
}

export type StrKeyKind = "account" | "contract" | "muxed";

/** Decode a Stellar StrKey and verify version byte + CRC16 checksum. */
export function decodeStellarStrKey(input: string): { kind: StrKeyKind; bytes: Uint8Array } | null {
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
export function isStellarAccountId(address: string): boolean {
  return decodeStellarStrKey(address)?.kind === "account";
}

export function isStellarContractId(address: string): boolean {
  return decodeStellarStrKey(address)?.kind === "contract";
}

export function isStellarMuxedAddress(address: string): boolean {
  return decodeStellarStrKey(address)?.kind === "muxed";
}

export const STELLAR_ADDRESS_RE = /^G[A-Z2-7]{55}$/;
export const ALPHA_WALLET_RE = /^(?:0x[0-9a-fA-F]{40}|r[1-9A-HJ-NP-Za-km-z]{24,34}|T[1-9A-HJ-NP-Za-km-z]{33}|G[A-Z2-7]{55}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;

/** XRPL classic address alphabet (distinct from Bitcoin base58). */
const XRPL_BASE58_ALPHABET = "rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz";

function rotr32(n: number, x: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Sync SHA-256 so classic-address checks stay usable from client components. */
function sha256Bytes(message: Uint8Array): Uint8Array {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const bitLen = message.length * 8;
  const withPad = new Uint8Array(((message.length + 9 + 63) >> 6) << 6);
  withPad.set(message);
  withPad[message.length] = 0x80;
  const view = new DataView(withPad.buffer);
  view.setUint32(withPad.length - 4, bitLen, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let i = 0; i < withPad.length; i += 64) {
    for (let j = 0; j < 16; j++) w[j] = view.getUint32(i + j * 4, false);
    for (let j = 16; j < 64; j++) {
      const s0 = rotr32(7, w[j - 15]) ^ rotr32(18, w[j - 15]) ^ (w[j - 15] >>> 3);
      const s1 = rotr32(17, w[j - 2]) ^ rotr32(19, w[j - 2]) ^ (w[j - 2] >>> 10);
      w[j] = (w[j - 16] + s0 + w[j - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let j = 0; j < 64; j++) {
      const S1 = rotr32(6, e) ^ rotr32(11, e) ^ rotr32(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[j] + w[j]) >>> 0;
      const S0 = rotr32(2, a) ^ rotr32(13, a) ^ rotr32(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

function decodeXrplBase58(input: string): Uint8Array | null {
  if (!input) return null;
  const bytes = [0];
  for (const ch of input) {
    const val = XRPL_BASE58_ALPHABET.indexOf(ch);
    if (val < 0) return null;
    let carry = val;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j] * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (let k = 0; k < input.length && input[k] === XRPL_BASE58_ALPHABET[0]; k++) bytes.push(0);
  return Uint8Array.from(bytes.reverse());
}

/** Classic XRPL account: r..., base58check with version 0x00 and a valid double-SHA256 checksum. */
export function isValidXrplClassicAddress(address: string): boolean {
  const decoded = decodeXrplBase58(address);
  if (!decoded || decoded.length !== 25 || decoded[0] !== 0) return false;
  const payload = decoded.subarray(0, 21);
  const checksum = decoded.subarray(21);
  const computed = sha256Bytes(sha256Bytes(payload)).subarray(0, 4);
  return checksum.every((b, i) => b === computed[i]);
}

export function isXrplAddress(address: string): boolean {
  const trimmed = address.trim();
  return XRPL_ADDRESS_RE.test(trimmed) && isValidXrplClassicAddress(trimmed);
}

export function isTronAddress(address: string): boolean {
  return TRON_ADDRESS_RE.test(address.trim());
}

export function isSolanaAddress(address: string): boolean {
  const trimmed = address.trim();
  return SOLANA_ADDRESS_RE.test(trimmed) && !XRPL_ADDRESS_RE.test(trimmed) && !TRON_ADDRESS_RE.test(trimmed);
}

/** Stellar classic account: G..., 56-char StrKey with a valid CRC16-XModem checksum. */
export function isStellarAddress(address: string): boolean {
  const trimmed = address.trim();
  return STELLAR_ADDRESS_RE.test(trimmed) && isStellarAccountId(trimmed);
}

/** Detect which chain an alpha-wallet address belongs to (null when unrecognized). */
export function detectAddressChain(address: string): Chain | "evm" | null {
  const trimmed = address.trim();
  if (EVM_ADDRESS_RE.test(trimmed)) return "evm";
  if (isXrplAddress(trimmed)) return "xrpl";
  if (isTronAddress(trimmed)) return "tron";
  if (isStellarAddress(trimmed)) return "stellar";
  if (isSolanaAddress(trimmed)) return "solana";
  return null;
}

const mirrorId = z.string().trim().min(1);
export const mirrorIds = z.array(mirrorId).min(1);
const cap = z.number().finite().nonnegative();

// The API accepts string chain keys, including keys added by newer clients.
export const mirrorMutation = z.object({
  id: mirrorId,
  ids: mirrorIds,
  alphaWallet: z.string().trim().regex(ALPHA_WALLET_RE),
  // Optional shorthand: chain: "xrpl" targets an XRPL alpha wallet on the XRPL only.
  chain: z.string().trim().min(1).max(32),
  mode: z.enum(["paper", "live"]),
  perTradeCapUsd: cap,
  dailyCapUsd: cap,
  userRatioPct: z.number().min(0).max(100),
  allowedChains: z.array(z.string()).transform(keys => keys as Chain[]),
  denylistTokens: z.array(z.string()),
  status: z.enum(["active", "paused"]),
}).partial();

export const mirrorQueueSignalSchema = z.object({
  alphaWallet: z.string().trim().regex(ALPHA_WALLET_RE),
  chain: z.string().trim().min(1).max(32),
  newTransfers: z.number().int().min(1).max(1000).default(1),
  timestamp: z.string().datetime().optional(),
  status: z.enum(["queued", "simulated", "recorded", "pending_chain", "executed", "failed"]).default("queued"),
  txHash: z.string().trim().min(8).max(128).optional(),
  txType: z.string().trim().min(1).max(48).optional(),
  ledgerSeq: z.number().int().positive().optional(),
  detail: z.string().trim().max(240).optional(),
  executionMode: z.enum(["paper", "client_sign"]).optional(),
});

export const mirrorQueueIngestSchema = z.union([
  z.object({
    signals: z.array(mirrorQueueSignalSchema).min(1).max(100),
  }),
  mirrorQueueSignalSchema,
]);

const proofFields = {
  address: z.string(),
  message: z.string(),
  challengeToken: z.string(),
};

export const verificationRequest = z.discriminatedUnion("chain", [
  z.object({ ...proofFields, chain: z.literal("evm"), signature: z.string() }),
  z.object({
    ...proofFields,
    chain: z.literal("solana"),
    // The verifier also accepts a 64-byte Solana signature as a JSON array.
    signature: z.union([z.string(), z.array(z.number().int().min(0).max(255)).length(64)]),
  }),
]);

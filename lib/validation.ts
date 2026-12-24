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

export function isXrplAddress(address: string): boolean {
  return XRPL_ADDRESS_RE.test(address.trim());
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

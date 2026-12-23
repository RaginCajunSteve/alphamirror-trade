import { z } from "zod";
import type { Chain } from "./types";

export const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
export const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const XRPL_ADDRESS_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
export const TRON_ADDRESS_RE = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
export const ALPHA_WALLET_RE = /^(?:0x[0-9a-fA-F]{40}|r[1-9A-HJ-NP-Za-km-z]{24,34}|T[1-9A-HJ-NP-Za-km-z]{33}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;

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

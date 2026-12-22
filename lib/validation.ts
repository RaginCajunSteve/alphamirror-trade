import { z } from "zod";
import type { Chain } from "./types";

const mirrorId = z.string().trim().min(1);
export const mirrorIds = z.array(mirrorId).min(1);
const cap = z.number().finite().nonnegative();

// The API accepts string chain keys, including keys added by newer clients.
export const mirrorMutation = z.object({
  id: mirrorId,
  ids: mirrorIds,
  alphaWallet: z.string().trim().regex(/^(?:0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/),
  mode: z.enum(["paper", "live"]),
  perTradeCapUsd: cap,
  dailyCapUsd: cap,
  userRatioPct: z.number().min(0).max(100),
  allowedChains: z.array(z.string()).transform(keys => keys as Chain[]),
  denylistTokens: z.array(z.string()),
  status: z.enum(["active", "paused"]),
}).partial();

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

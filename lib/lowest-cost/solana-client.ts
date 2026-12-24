/**
 * Non-custodial Solana Live Mirror (client-signed only) powered by Helius APIs,
 * Jupiter/DFlow swap routing, Helius Priority Fees, and Helius Sender (/fast).
 */
import { walletFetch } from "../wallet-auth-client";
import type { Connection } from '@solana/web3.js';
import {
  broadcastSolanaTransaction,
  requestSolanaSwap,
  type SolanaPriorityLevel,
  type SolanaSenderTier,
  type SolanaSwapProvider,
} from './jupiter-client';
import type { PendingMirror, SolanaMirrorCaps, SolanaWallet } from './types';

export interface SolanaMirrorExecOptions {
  provider?: SolanaSwapProvider;
  priorityLevel?: SolanaPriorityLevel;
  useSender?: boolean;
  senderTier?: SolanaSenderTier;
  mevProtect?: boolean;
  confirmWarning?: (message: string) => boolean | Promise<boolean>;
}

export interface SolanaMirrorExecResult {
  signature: string;
  provider: 'jupiter' | 'dflow';
  route: 'helius-sender' | 'helius-rpc' | 'helius-z2';
  priorityMicroLamports: number;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export async function getPendingSolanaMirrors(userId: string) {
  const res = await walletFetch(`/pending-mirrors?userId=${encodeURIComponent(userId)}`);
  const data: { pending?: PendingMirror[] } = await res.json();
  return data.pending || [];
}

export async function executeSolanaMirror(
  pending: PendingMirror,
  userWallet: SolanaWallet,
  userCaps: SolanaMirrorCaps | unknown,
  connection: Connection,
  options?: SolanaMirrorExecOptions,
): Promise<SolanaMirrorExecResult> {
  const tokenIn = pending.token_in || pending.tokenIn;
  const tokenOut = pending.token_out || pending.tokenOut;
  const amountStr = pending.amount_in || pending.scaled_amount || pending.amountIn || '0';
  const alpha = pending.alpha_wallet || pending.alphaWallet;

  if (!tokenIn || !tokenOut) {
    throw new Error('Pending Solana mirror is missing token mints');
  }
  if (tokenIn === tokenOut) {
    throw new Error('Pending Solana mirror has identical input and output mints');
  }
  if (!/^\d+$/.test(String(amountStr).trim()) || BigInt(String(amountStr).trim()) <= BigInt(0)) {
    throw new Error('Pending Solana mirror has zero or invalid amount');
  }

  const capsObj = (userCaps && typeof userCaps === 'object' ? userCaps : {}) as SolanaMirrorCaps;
  const slippageBps = pending.slippage_bps ?? capsObj.slippageBps ?? 100;
  const pubkeyStr = userWallet?.publicKey?.toBase58?.() || String(userWallet?.publicKey || '');
  if (!pubkeyStr) {
    throw new Error('Connect a Solana wallet to sign this mirror');
  }

  const senderTier: SolanaSenderTier = options?.senderTier ?? 'swqos';

  // 1. Quote + build unsigned versioned tx with Helius priority fee, Sender tip, CU sizing, and Token Shield
  const built = await requestSolanaSwap({
    inputMint: tokenIn,
    outputMint: tokenOut,
    amount: String(amountStr).trim(),
    slippageBps,
    userPublicKey: pubkeyStr,
    provider: options?.provider ?? 'auto',
    priorityLevel: options?.priorityLevel ?? 'medium',
    senderTier,
    action: 'build',
  });
  if (!built.swapTransaction) {
    throw new Error('No unsigned Solana swap transaction returned');
  }

  // Token safety & price impact guardrails (>5% warn, >10% or critical shield warning requires fresh confirmation)
  const safety = built.tokenSafety;
  if (safety && (safety.hasCriticalWarning || safety.priceImpactLevel === 'high' || safety.priceImpactLevel === 'warn')) {
    const reasons: string[] = [];
    if (safety.priceImpactLevel === 'high') {
      reasons.push(`HIGH price impact (${safety.priceImpactPct.toFixed(2)}% > 10%)`);
    } else if (safety.priceImpactLevel === 'warn') {
      reasons.push(`Elevated price impact (${safety.priceImpactPct.toFixed(2)}% > 5%)`);
    }
    if (safety.hasCriticalWarning) {
      const critMsgs = Object.values(safety.warnings || {})
        .flat()
        .filter((w) => w.severity === 'critical')
        .map((w) => w.message || w.type);
      reasons.push(`Token Shield CRITICAL warning: ${critMsgs.join('; ')}`);
    }
    if (options?.confirmWarning) {
      const ok = await options.confirmWarning(
        `Safety check before signing:\n\n${reasons.join('\n')}\n\nProceed to sign this swap in your wallet?`,
      );
      if (!ok) throw new Error('Swap cancelled by user after safety warning');
    } else if (safety.priceImpactLevel === 'high' || safety.hasCriticalWarning) {
      throw new Error(`Blocked unsafe swap: ${reasons.join('; ')}`);
    }
  }

  // 2. Client-side non-custodial signing via Phantom / Solflare / Backpack
  const txBuffer = Uint8Array.from(atob(built.swapTransaction), (c) => c.charCodeAt(0));
  // Loaded on demand: @solana/web3.js is only needed once a swap transaction has been built.
  const { VersionedTransaction } = await import('@solana/web3.js');
  const transaction = VersionedTransaction.deserialize(txBuffer);
  const signedTx = await userWallet.signTransaction(transaction);
  const signedBytes = signedTx.serialize();

  // 3. Broadcast via Helius Sender (/fast) with automatic Helius RPC fallback
  let signature: string;
  let route: 'helius-sender' | 'helius-rpc' | 'helius-z2' = 'helius-rpc';
  try {
    const broadcast = await broadcastSolanaTransaction(bytesToBase64(signedBytes), {
      useSender: options?.useSender ?? true,
      swqosOnly: senderTier === 'swqos',
      mevProtect: options?.mevProtect ?? true,
    });
    signature = broadcast.signature;
    route = broadcast.route;
  } catch {
    signature = await connection.sendRawTransaction(signedBytes, { skipPreflight: true });
    route = 'helius-rpc';
  }

  await connection.confirmTransaction(signature, 'confirmed');

  await walletFetch('/record-solana-mirror', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pendingId: pending.id, userId: pubkeyStr, alpha, jupiterTx: signature }),
  });

  return {
    signature,
    provider: built.provider,
    route,
    priorityMicroLamports: built.priorityFee?.recommendedMicroLamports ?? 0,
  };
}

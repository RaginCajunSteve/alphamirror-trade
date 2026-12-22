/**
 * Solana Jupiter Live Mirror (client only) - adapted for main site
 */
import { walletFetch } from "../wallet-auth-client";
import { Connection, VersionedTransaction } from '@solana/web3.js';
import { getJupiterQuote, buildJupiterSwapTransaction } from './jupiter-client';
import type { PendingMirror, SolanaMirrorCaps, SolanaWallet } from './types';

export async function getPendingSolanaMirrors(userId: string) {
  const res = await walletFetch(`/pending-mirrors?userId=${encodeURIComponent(userId)}`);
  const data: { pending?: PendingMirror[] } = await res.json();
  return data.pending || [];
}

export async function executeSolanaMirror(
  pending: PendingMirror,
  userWallet: SolanaWallet,
  userCaps: SolanaMirrorCaps | unknown,
  connection: Connection
) {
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

  const quote = await getJupiterQuote({
    inputMint: tokenIn,
    outputMint: tokenOut,
    amount: String(amountStr).trim(),
    slippageBps,
  });
  if (!quote) throw new Error('No Jupiter quote');

  const pubkeyStr = userWallet?.publicKey?.toBase58?.() || String(userWallet?.publicKey || '');

  const built = await buildJupiterSwapTransaction(quote, pubkeyStr);
  const swapTransaction = built.swapTransaction || built.swap_transaction!;

  // Browser safe
  const txBuffer = Uint8Array.from(atob(swapTransaction), (c) => c.charCodeAt(0));
  const transaction = VersionedTransaction.deserialize(txBuffer);

  const signedTx = await userWallet.signTransaction(transaction);
  const signature = await connection.sendRawTransaction(signedTx.serialize());
  await connection.confirmTransaction(signature, 'confirmed');

  await walletFetch('/record-solana-mirror', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pendingId: pending.id, userId: pubkeyStr, alpha, jupiterTx: signature }),
  });

  return signature;
}

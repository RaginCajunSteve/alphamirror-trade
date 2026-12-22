import type { VersionedTransaction } from '@solana/web3.js';
import type { Eip1193Provider } from 'ethers';

export interface SolanaMirrorCaps {
  perTrade?: number | string;
  dailyMax?: number | string;
  slippageBps?: number;
}

export interface SolanaMirror {
  id: number;
  userId: string;
  alphaWallet: string;
  chain: 'solana';
  active: boolean;
  caps: SolanaMirrorCaps;
  createdAt: number;
}

export interface PendingMirror {
  id: number;
  user_id: string;
  chain?: 'bsc' | 'bnb' | 'solana';
  alpha_wallet?: string;
  alphaWallet?: string;
  token_in?: string | null;
  tokenIn?: string;
  token_out?: string | null;
  tokenOut?: string;
  amount_in?: string;
  amountIn?: string;
  scaled_amount?: string;
  slippage_bps?: number;
  router?: string;
  decimals_in?: number;
  status?: string;
  token_in_meta?: { symbol: string | null; name: string | null; logo: string | null };
  token_out_meta?: { symbol: string | null; name: string | null; logo: string | null };
}

export interface SolanaWallet {
  publicKey?: { toBase58?(): string } | null;
  signTransaction(transaction: VersionedTransaction): Promise<VersionedTransaction>;
}

export type WalletWindow = Window & {
  ethereum?: Eip1193Provider;
  solana?: SolanaWallet;
};

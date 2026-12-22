import type { VersionedTransaction } from '@solana/web3.js';
import type { Eip1193Provider } from 'ethers';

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
  router?: string;
  decimals_in?: number;
  status?: string;
}

export interface SolanaWallet {
  publicKey?: { toBase58?(): string } | null;
  signTransaction(transaction: VersionedTransaction): Promise<VersionedTransaction>;
}

export type WalletWindow = Window & {
  ethereum?: Eip1193Provider;
  solana?: SolanaWallet;
};

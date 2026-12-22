/**
 * Non-custodial Solana swap, Helius wallet-reading, priority-fee, and Sender client.
 * All swap transactions are returned unsigned and must be signed client-side by the user's wallet.
 */
const JUPITER_QUOTE_API = 'https://lite-api.jup.ag/swap/v1/quote';
const JUPITER_SWAP_API = 'https://lite-api.jup.ag/swap/v1/swap';

export type SolanaSwapProvider = 'auto' | 'jupiter' | 'dflow';
export type SolanaPriorityLevel = 'low' | 'medium' | 'high' | 'veryHigh';
export type SolanaSenderTier = 'swqos' | 'max';

export interface SolanaTokenShieldWarning {
  type: string;
  message: string;
  severity: 'info' | 'warning' | 'critical' | string;
}

export interface SolanaWalletIdentity {
  name: string | null;
  category: string | null;
  type: string;
  tags: string[];
}

export interface SolanaWalletFundedBy {
  funder: string;
  funderName: string | null;
  funderType: string | null;
  amount: number | null;
  symbol: string;
  date: string | null;
}

export interface JupiterQuoteParams {
  inputMint: string;
  outputMint: string;
  amount: string | number;
  slippageBps?: number;
}

export interface SolanaWalletToken {
  mint: string;
  symbol: string;
  name: string;
  balance: number;
  decimals: number;
  usdValue: number | null;
  pricePerToken: number | null;
}

export interface SolanaParsedSwap {
  signature: string;
  timestamp: number;
  source: string;
  description: string;
  wallet: string;
  tokenIn: string | null;
  amountIn: string | null;
  tokenOut: string | null;
  amountOut: string | null;
}

export interface SolanaWalletOverview {
  address: string;
  solBalance: number;
  solUsdValue: number | null;
  totalUsdValue: number | null;
  tokens: SolanaWalletToken[];
  recentSwaps: SolanaParsedSwap[];
  source: 'wallet-api' | 'das';
  swapsSource?: string;
  swapsUnavailable?: boolean;
  identity?: SolanaWalletIdentity | null;
  fundedBy?: SolanaWalletFundedBy | null;
}

export interface SolanaPriorityFeeResponse {
  recommendedMicroLamports: number;
  maxLamports: number;
  levels: Record<SolanaPriorityLevel, number>;
  priorityLevel: SolanaPriorityLevel;
  capped: boolean;
  fallback: boolean;
}

export interface SolanaSwapBuildParams {
  inputMint: string;
  outputMint: string;
  amount: string | number;
  slippageBps?: number;
  userPublicKey?: string;
  provider?: SolanaSwapProvider;
  priorityLevel?: SolanaPriorityLevel;
  senderTier?: SolanaSenderTier;
  action?: 'quote' | 'build';
}

export interface SolanaSwapResponse {
  provider: 'jupiter' | 'dflow';
  fallbackFrom?: string;
  quote: {
    inputMint: string;
    outputMint: string;
    inAmount: string;
    outAmount: string;
    minOutAmount: string;
    priceImpactPct: string;
    slippageBps: number;
  };
  priorityFee: SolanaPriorityFeeResponse;
  swapTransaction?: string;
  lastValidBlockHeight?: number;
  devEndpoint?: boolean;
  senderTip?: {
    account: string;
    lamports: number;
    tier: SolanaSenderTier;
    injected: boolean;
  };
  computeUnits?: {
    simulated: number | null;
    limit: number | null;
    source: 'simulation' | 'default';
  };
  tokenSafety?: {
    warnings: Record<string, SolanaTokenShieldWarning[]>;
    hasCriticalWarning: boolean;
    shieldUnavailable: boolean;
    priceImpactPct: number;
    priceImpactLevel: 'ok' | 'warn' | 'high';
  };
}

export interface SolanaBroadcastResponse {
  signature: string;
  route: 'helius-sender' | 'helius-rpc' | 'helius-z2';
  senderFallbackReason?: string;
}

export async function fetchSolanaWalletOverview(
  address: string,
  options?: { includeLabels?: boolean },
): Promise<SolanaWalletOverview> {
  const qs = options?.includeLabels ? '&includeLabels=1' : '';
  const res = await fetch(`/solana-wallet?address=${encodeURIComponent(address)}${qs}`);
  const data = (await res.json().catch(() => null)) as (SolanaWalletOverview & { error?: string }) | null;
  if (!res.ok || !data) {
    throw new Error(data?.error || 'Failed to read Solana wallet via Helius');
  }
  return data;
}

export async function fetchSolanaPriorityFee(
  priorityLevel: SolanaPriorityLevel = 'medium',
): Promise<SolanaPriorityFeeResponse> {
  const res = await fetch(`/solana-priority-fee?level=${encodeURIComponent(priorityLevel)}`);
  const data = (await res.json().catch(() => null)) as (SolanaPriorityFeeResponse & { error?: string }) | null;
  if (!res.ok || !data) {
    throw new Error(data?.error || 'Failed to fetch Solana priority fee');
  }
  return data;
}

export async function requestSolanaSwap(params: SolanaSwapBuildParams): Promise<SolanaSwapResponse> {
  const res = await fetch('/solana-swap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      inputMint: params.inputMint,
      outputMint: params.outputMint,
      amount: String(params.amount),
      slippageBps: params.slippageBps ?? 100,
      userPublicKey: params.userPublicKey,
      provider: params.provider ?? 'auto',
      priorityLevel: params.priorityLevel ?? 'medium',
      senderTier: params.senderTier ?? 'swqos',
      action: params.action ?? 'build',
    }),
  });
  const data = (await res.json().catch(() => null)) as (SolanaSwapResponse & { error?: string }) | null;
  if (!res.ok || !data) {
    throw new Error(data?.error || 'Failed to build Solana swap transaction');
  }
  return data;
}

export async function broadcastSolanaTransaction(
  signedTransaction: string,
  options?: { useSender?: boolean; swqosOnly?: boolean; mevProtect?: boolean },
): Promise<SolanaBroadcastResponse> {
  const res = await fetch('/solana-send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      signedTransaction,
      useSender: options?.useSender ?? true,
      swqosOnly: options?.swqosOnly ?? true,
      mevProtect: options?.mevProtect ?? false,
    }),
  });
  const data = (await res.json().catch(() => null)) as (SolanaBroadcastResponse & { error?: string }) | null;
  if (!res.ok || !data?.signature) {
    throw new Error(data?.error || 'Failed to broadcast Solana transaction');
  }
  return data;
}

export async function getJupiterQuote(params: JupiterQuoteParams): Promise<unknown> {
  const url = new URL(JUPITER_QUOTE_API);
  url.searchParams.set('inputMint', params.inputMint);
  url.searchParams.set('outputMint', params.outputMint);
  url.searchParams.set('amount', String(params.amount));
  url.searchParams.set('slippageBps', String(params.slippageBps || 50));

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error('Jupiter quote failed');
  return res.json();
}

type JupiterSwapResponse =
  | { swapTransaction: string; swap_transaction?: string }
  | { swapTransaction?: string; swap_transaction: string };

export async function buildJupiterSwapTransaction(
  quoteResponse: unknown,
  userPublicKey: string,
): Promise<JupiterSwapResponse> {
  const res = await fetch(JUPITER_SWAP_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      quoteResponse,
      userPublicKey,
      wrapAndUnwrapSol: true,
      prioritizationFeeLamports: 'auto',
    }),
  });
  if (!res.ok) throw new Error('Failed to build Jupiter swap tx');
  return res.json();
}

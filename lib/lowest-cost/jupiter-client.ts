/**
 * Minimal Jupiter Swap v1 client (adapted)
 */
const JUPITER_QUOTE_API = 'https://lite-api.jup.ag/swap/v1/quote';
const JUPITER_SWAP_API = 'https://lite-api.jup.ag/swap/v1/swap';

export interface JupiterQuoteParams {
  inputMint: string;
  outputMint: string;
  amount: string | number;
  slippageBps?: number;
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

/**
 * XRPL facts for Alpha Mirror support (chat assistant, email drafts, investigator, /support FAQ).
 * Checked against the official XRPL docs (https://xrpl.org/llms.txt) and live mainnet server_info
 * on 2026-12-22 (reserve base 1 XRP, reserve increment 0.2 XRP). Keep wording consistent with
 * components/XrplCopyPanel.tsx.
 */

export const XRPL_DOCS = {
  index: "https://xrpl.org/llms.txt",
  reserves: "https://xrpl.org/docs/concepts/accounts/reserves",
  trustLines: "https://xrpl.org/docs/concepts/tokens/fungible-tokens/trust-lines-and-issuing",
  dex: "https://xrpl.org/docs/concepts/tokens/decentralized-exchange",
} as const;

export const XRPL_SUPPORT_FACTS: string[] = [
  "XRPL (XRP Ledger) copy trades on Alpha Mirror are non-custodial and client-signed. They use native ledger transactions (OfferCreate on the built-in XRPL DEX, which also routes through AMM pools), not EVM smart contracts, and there is no token allowance or keeper on XRPL. You review and sign every XRPL transaction yourself with Crossmark or GemWallet (browser extensions). For Xaman (formerly Xumm), the page shows the unsigned OfferCreate payload and a link to open Xaman. Alpha Mirror never holds your XRPL seed or keys.",
  "XRPL OfferCreate mirrors are sent with the Immediate-or-Cancel flag, so any part that cannot fill right away is cancelled instead of resting on the order book. A slippage guardrail sets the minimum you receive.",
  "To sell an issued token such as RLUSD or USDC on the XRPL DEX, your account must hold that token on a trust line to its issuer. When you buy an issued token from an ordinary issuer, the ledger can create the trust line automatically. Issuers that require authorized trust lines are the exception. A trust line is a ledger object and adds to your account reserve.",
  "Every XRPL account must keep a base reserve (currently 1 XRP on mainnet), plus an owner reserve (currently 0.2 XRP) for each object it owns, such as a trust line or an open offer. XRP held as reserve cannot be spent. If a transaction fails for reserve or trust-line reasons, check your available XRP and trust lines. Current values: https://xrpl.org/docs/concepts/accounts/reserves",
  "XRPL addresses start with \"r\". Never share your XRPL seed, secret, or private key with anyone, including support.",
  "Official XRPL documentation index for AI tools: https://xrpl.org/llms.txt. DEX: https://xrpl.org/docs/concepts/tokens/decentralized-exchange. Trust lines: https://xrpl.org/docs/concepts/tokens/fungible-tokens/trust-lines-and-issuing.",
];

export function xrplSupportFactsPlainText(): string {
  return XRPL_SUPPORT_FACTS.map((f) => `- ${f}`).join("\n");
}

export const xrplSupportFaq: Array<{ question: string; answer: string }> = [
  {
    question: "How does XRPL copy trading work on Alpha Mirror?",
    answer: `${XRPL_SUPPORT_FACTS[0]} ${XRPL_SUPPORT_FACTS[1]}`,
  },
  {
    question: "Why does my XRPL account need extra XRP or a trust line?",
    answer: `${XRPL_SUPPORT_FACTS[2]} ${XRPL_SUPPORT_FACTS[3]}`,
  },
];

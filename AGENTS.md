# AGENTS.md — Alpha Mirror (alphamirror.trade)

Guidance for AI coding agents (Codex, Grok Build, Claude Code, Cursor) working in this repo.

## Project
- Next.js app deployed to Cloudflare Workers via OpenNext (`.github/workflows/deploy-cloudflare.yml` deploys on push to `main`).
- Background Workers live in `workers/` (keeper, indexer, support agent, support jobs, inbox/billing email, ops loop).
- Checks: `npm run lint`, `npx tsc --noEmit -p .`, the `node --experimental-strip-types tests/*.test.mjs` commands listed in the workflow, and `npm run build`.

## Safety rules
- Never commit or print secrets (API keys, seeds, private keys, Cloudflare/Stripe tokens).
- Alpha Mirror is non-custodial. Never add code that takes custody of user funds or keys, and never sign or submit transactions on a user's behalf without the user's own wallet signature.
- Trading/desk risk rules are set by the owner only; do not change them here.

## XRPL (XRP Ledger) AI tools and skills
Official source: https://xrpl.org/resources/dev-tools/ai-tools

Documentation MCP servers (public, no key):
- XRPL Docs MCP Server (primary): `https://mcp.xrpledger.ai` — tools `XRPLDocsTarget___search_documentation`, `XRPLDocsTarget___read_documentation`, `XRPLDocsTarget___read_sections`. Covers xrpl.org, opensource.ripple.com, docs.xrplevm.org, XRPL-Standards, xrpl.js and xrpl-py docs.
- xrpl.org MCP Server (backup, xrpl.org only): `https://xrpl.org/mcp` — tools `discover`, `execute`, `submit-feedback`.
- Without MCP, use the docs index `https://xrpl.org/llms.txt`; every docs page also has a `.md` version (append `.md` to the URL).

Official skills vendored in this repo (see `.agents/skills/XRPL-SKILLS-SOURCE.md` for source commits):
- `.agents/skills/xrpl-dev/` — XRPL Commons development skill (SDK clients, tokens, NFTs, DEX/AMM, frontend, security).
- `.agents/skills/xrpl-payments/` — payments, RLUSD/IOU trust lines, cross-currency, escrow.
- `.agents/skills/xrpl-trading/` — DEX OfferCreate/OfferCancel, order books (use funded amounts), AMM.
- `.agents/skills/xrpl-agent-wallet/` — wallet, signing and submission discipline. In this project, signing always happens in the user's own wallet (Crossmark, GemWallet, Xaman on XRPL).

Desk rule that overrides the upstream skills: build and simulate only; never sign or submit an XRPL transaction without the owner's explicit confirmation of that exact transaction.

## XRPL code in this repo
- `components/XrplCopyPanel.tsx` — non-custodial XRPL DEX copy panel (book_offers / amm_info quotes, OfferCreate with Immediate-or-Cancel, Crossmark / GemWallet / Xaman).
- `lib/xrpl-support-knowledge.ts` — XRPL facts used by the support chat assistant, email drafts, investigator, and /support FAQ.
- `tests/xrpl-support.test.mjs`, `tests/xrpl-ai-support.test.mjs` — XRPL tests.

## Binance AI tools and skills (Binance.US for exchange / spot)
Official skills source: https://github.com/binance/binance-skills-hub and https://developers.binance.com/en/docs/sdks-tools/integrations/skills-hub

**US restriction:** the owner is US-based. All centralized-exchange (CEX) and spot API work targets **Binance.US**, not global Binance. Global `binance.com`, `api.binance.com`, and the global Binance Agentic MCP server `https://agent.binance.com/mcp/agentic` are geo-blocked in the US. See `.agents/skills/BINANCE-US.md`.

Binance.US endpoints:
- REST: `https://api.binance.us` — e.g. `GET /api/v3/ping`, `GET /api/v3/ticker/price?symbol=BTCUSD`, `/api/v3/exchangeInfo`, `/api/v3/depth`, `/api/v3/klines`.
- WebSocket streams: `wss://stream.binance.us:9443` — e.g. `wss://stream.binance.us:9443/ws/btcusd@trade`.
- Spot only (USD pairs such as `BTCUSD`); no global Binance futures, margin, or Convert.
- Authenticated calls read credentials only from the env vars `BINANCE_US_API_KEY` and `BINANCE_US_API_SECRET`. Never commit, log, or print them.
- Docs: https://docs.binance.us
- MCP: the global `binance-mcp-server` (`https://agent.binance.com/mcp/agentic`, OAuth 2.1 + PKCE) is documented at https://developers.binance.com/en/docs/agent-native/mcp-server but is not usable from the US. There is no official Binance.US MCP server.

Official skills vendored in this repo (unmodified upstream copies; see `.agents/skills/BINANCE-SKILLS-SOURCE.md` for the source commit and full list):
- BSC / BNB Chain and on-chain research (most relevant to Alpha Mirror, which ranks BSC wallets on `/leaderboard` and supports client-signed PancakeSwap swaps on BSC): `.agents/skills/binance-leaderboard/`, `binance-wallet-tracker/`, `query-address-info/`, `query-token-info/`, `query-token-audit/`, `trading-signal/`, `binance-trading-signal/`, `crypto-market-rank/`, `meme-rush/`.
- Wallet actions: `.agents/skills/binance-agentic-wallet/`, `binance-onchain-copy-trader/`.
- Global Binance exchange/product skills, kept as reference only (their CEX endpoints are global Binance, so use Binance.US endpoints above instead): `.agents/skills/binance/`, `fiat/`, `onchain-pay/`, `p2p/`, `payment/`, `academy-skill/`, `square-post/`, plus `binance-prediction-updown/`, `binance-sports-ai-analyzer/`, `binance-tokenized-securities-info/`.

Rules that override the upstream skills: use them for reference and read-only research only. Never place, cancel, or modify an order, swap, transfer, withdrawal, payment, or public post without the owner's explicit confirmation of that exact action. Alpha Mirror stays non-custodial: users sign in their own wallets, and no Binance skill or MCP tool signs or submits on a user's behalf.

## Binance Web3 data used by Alpha Mirror
- BSC leaderboard discovery: `lib/indexer/binance-bsc-leaderboard.ts` reads the public Binance Web3 on-chain leaderboard (`https://web3.binance.com/bapi/defi/v1/public/wallet-direct/market/leaderboard/query?chainId=56...`), the address source used by the official `binance-onchain-copy-trader` skill (`baw leaderboard query -c 56`). Merged into `/api/leaderboard` (all-chains and `chain=bsc`), KV-cached 30 min, 4 s timeout, falls back to the unchanged leaderboard on any error. Wallet and copy pages fall back to these wallets via `findBinanceBscWallet`. Pages 0 and 2 are fetched (upstream pages 0 and 1 are identical), and each added wallet carries `binanceLeaderboardScore`, a deterministic version of the official `binance-leaderboard` skill's 6-dimension score (win rate, stability, drawdown, tags, PnL, follow-friendly); added wallets are ordered by that score.
- Wallet holdings: `lib/indexer/binance-wallet-holdings.ts` reads Binance Web3 active positions (`/bapi/defi/v3/public/wallet-direct/buw/wallet/address/pnl/active-position-list/ai`, the official `query-address-info` positions endpoint that `binance-wallet-tracker` builds on) for BSC, Ethereum, Base and Solana wallet pages. KV-cached 10 min, 4 s timeout, hidden on any error.
- Both are read-only public endpoints, verified reachable from US IPs. Tests: `tests/binance-bsc-leaderboard.test.mjs`.

## Base AI tools and skills
Official source: https://docs.base.org/get-started/resources-for-ai-agents (docs index https://docs.base.org/llms.txt)

Documentation MCP server (public, no key or sign-in):
- Base docs MCP: `https://docs.base.org/mcp` — Streamable HTTP; tools `search_base_documentation`, `query_docs_filesystem_base_documentation`, `submit_feedback`. Docs search only; it cannot touch wallets or funds.
- Without MCP, use `https://docs.base.org/llms.txt` or `https://docs.base.org/llms-full.txt`; every docs page also has a `.md` version (append `.md` to the URL).
- The former "Base MCP" wallet server moved to Coinbase Developer Platform as Wallet MCP (`https://wallet-mcp.coinbase.com`, OAuth, Coinbase Wallet sign-in). It can prepare sends and swaps, so it is not configured for this repo.

Official skills vendored in this repo (unmodified upstream copies; see `.agents/skills/BASE-SKILLS-SOURCE.md` for the source commit):
- `.agents/skills/build-on-base/` — Base development playbook: network config (Base mainnet 8453, Base Sepolia 84532), Foundry contract deploys and BaseScan verification, Builder Codes (ERC-8021) attribution, agent registration, running a node. Most relevant to Alpha Mirror: Base is the default execution chain (`lib/execution-config.ts`, `lib/network-config.ts`), the mirror router is `contracts/MirrorRouter.sol`, and Base scripts are in `scripts/*base*`.
- `.agents/skills/vibenet/` — Base vibenet devnet (EIP-8130 native account abstraction, session keys, ERC-8168 gas sponsorship, 200ms blocks). Reference only; Alpha Mirror does not use vibenet.

Rules that override the upstream skills: do not run `.agents/skills/build-on-base/scripts/register.sh` (it registers a wallet with the Base builder code API) or `.agents/skills/vibenet/scripts/setup-viem-8130.sh` (it installs a viem fork into the project) without the owner's yes. Never deploy contracts, bridge, or send transactions without the owner's explicit confirmation of that exact action. Alpha Mirror stays non-custodial: users sign in their own wallets.

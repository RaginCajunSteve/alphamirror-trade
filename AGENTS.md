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

# Binance.US override (Steven, 2026-12-22) — read before using any Binance skill

Steven is a US user. Use **Binance.US**, not global Binance. Global `binance.com`, `api.binance.com` and the global Agentic MCP `https://agent.binance.com/mcp/agentic` are geo-blocked in the US (`api.binance.com` returned HTTP 451 from the box on 2026-12-22).

## CEX / spot (Binance.US only)
- REST base: `https://api.binance.us` — e.g. `GET /api/v3/ping`, `GET /api/v3/ticker/price?symbol=BTCUSD`, `/api/v3/exchangeInfo`, `/api/v3/depth`, `/api/v3/klines`, `/api/v3/account`, `/api/v3/order`.
- WebSocket streams: `wss://stream.binance.us:9443` — e.g. `wss://stream.binance.us:9443/ws/btcusd@trade`.
- Spot only. No futures, margin, or Convert products from global Binance. Symbols are USD pairs such as `BTCUSD`.
- Docs: https://docs.binance.us
- Authenticated calls read credentials only from env vars `BINANCE_US_API_KEY` and `BINANCE_US_API_SECRET`. Never print, log, or commit them. Use a read-only key where possible and IP-restrict it.
- The upstream `binance` skill (binance-cli) and the fiat / p2p / payment / onchain-pay / square-post / academy skills target global Binance and are kept only as unmodified reference. Do not point them at global endpoints for Steven.

## Web3 / BNB Chain skills
The binance-web3 skills (leaderboard, wallet tracker, token info/audit, address info, smart-money signals, market ranks, meme feed) use public on-chain data and stay useful as research references.

## MCP
There is no official Binance.US MCP server. Do not use `agent.binance.com` as the default CEX endpoint. Community Binance.US MCP servers exist but are unofficial; do not install one without Steven's approval.

## Trading rule
Read-only / paper by default. Never place, cancel, or modify an order, and never transfer, withdraw, or move funds, without Steven's explicit confirmation of that exact order or transfer.

## Skill categorization (full repo inspection, commit 3e13cce; repo contains only README, CONTRIBUTING and skills/)

### Beneficial, public, works for US users (verified from the box and pi17)
These call public Binance Web3 endpoints on `web3.binance.com` (`/bapi/defi/v1/public/...`), which answered normally (HTTP 200, code 000000) from the US box and pi17:
- `query-token-audit` — token security / honeypot / tax audit (BSC, Solana, Base, Ethereum). Useful for Pump, GMGN and AlphaMirror token checks.
- `query-token-info` — token search, metadata, price, holders, liquidity, klines.
- `query-address-info` — wallet token holdings on a chain.
- `trading-signal`, `binance-trading-signal` — smart-money buy/sell signals (BSC and Solana).
- `binance-leaderboard` — on-chain trader leaderboards and wallet scoring (BSC/Solana/Base/ETH). Relevant to AlphaMirror `/leaderboard`.
- `binance-wallet-tracker` — smart money / KOL wallet monitoring.
- `crypto-market-rank` — trending, Binance Alpha, smart-money inflow and meme rankings.
- `meme-rush` — launchpad meme feed (Pump.fun, Four.meme, etc.). Relevant to Pump / GMGN desks.
- `binance-tokenized-securities-info` — Ondo tokenized stock data (read-only).
- `binance-sports-ai-analyzer` — sports analysis (read-only).
The bundled `scripts/cli.mjs` of these skills worked without login (tested `trading-signal` smart-money on BSC).

### Wallet / action skills (installed as reference; login and confirmation required)
- `binance-agentic-wallet`, `binance-onchain-copy-trader`, `binance-prediction-updown`. They use the `baw` CLI (`@binance/agentic-wallet`), which requires a Binance Agentic Wallet login (`baw` returned NOT_LOGGED_IN on both machines). `binance-prediction-updown` scripts read klines from global `api.binance.com`; if used, read klines from `https://api.binance.us/api/v3/klines` instead. Any swap, order, send, approval or redemption needs Steven's explicit confirmation of that exact action.

### Global Binance CEX / product skills (reference only; not for US exchange use)
- `binance` (binance-cli: global Spot, USD-S Futures, Convert), `fiat`, `p2p`, `payment` (Binance Pay), `onchain-pay`, `square-post`, `academy-skill`. These target global `binance.com` / `api.binance.com` products. For any exchange spot or market-data need use Binance.US endpoints above. Global futures, margin and Convert are not available to US users and are excluded.

## Tools
- `baw` (`@binance/agentic-wallet` 1.13.3) installed on the box and pi17; not logged in.
- `binance-cli` (global Binance) intentionally not installed.
- Reference clones: `/workspace/binance-ref/binance-skills-hub/` (box), `/home/gold/binance-ref/binance-skills-hub/` (pi17).

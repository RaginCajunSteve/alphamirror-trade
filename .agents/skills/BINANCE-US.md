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

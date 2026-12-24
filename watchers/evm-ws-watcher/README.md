# AlphaMirror EVM WebSocket Watcher (`evm-ws-watcher`)

Lightweight async Rust daemon built for Raspberry Pi 5 (`pi17`, Linux ARM64, 8 GB RAM) to replace Alchemy Address Activity webhooks with low-latency, zero-Alchemy-CU EVM log streaming.

## How It Works

1. **Watchlist Sync**: Periodically fetches active mirror `alphaWallet` addresses grouped by allowed EVM chain from `GET /api/internal/watcher-watchlist` (authenticated with HMAC-SHA256 using `EVM_WATCHER_SECRET`), or reads a local JSON file (`WATCHLIST_FILE`).
2. **Persistent WebSocket Subscriptions**: Maintains one resilient `eth_subscribe` connection per enabled EVM chain (`logs` for ERC-20 `Transfer` and Uniswap V2/V3 `Swap` topics, or `newHeads` + `eth_getLogs` windowing) with periodic ping/pong liveness checks and exponential-backoff reconnects.
3. **Disconnect Gap Backfill**: Tracks the last observed block per chain. After any reconnect, queries `eth_blockNumber` and chunks `eth_getLogs` over the chain's HTTP fallback RPC so no blocks are missed across disconnect windows.
4. **Local Filtering & Dedupe**: Matches only outgoing/initiated events touching active mirror wallets, deduplicates `(chain, txHash, wallet)` in a bounded TTL cache, and POSTs signed JSON payloads (`x-evm-watcher-timestamp` + `x-evm-watcher-signature` HMAC-SHA256) to `POST /api/webhooks/evm-watcher`.
5. **Health Endpoint**: Exposes `GET http://127.0.0.1:9095/health` with uptime, per-chain connection status, last block, reconnects, and event counters.

## Build on `pi17` (ARM64)

```bash
# Install Rust on pi17 if not already installed
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
source "$HOME/.cargo/env"

# Build release binary (uses pure-Rust rustls, no OpenSSL dev headers required)
cd watchers/evm-ws-watcher
cargo build --release
```

The release binary is at `target/release/evm-ws-watcher` and typically uses <50 MB RAM at runtime.

## Setup & Systemd Deployment

1. Generate a 32-byte shared secret and set it on Cloudflare Workers (`wrangler secret put EVM_WATCHER_SECRET`) and in `/opt/alphamirror-watcher/.env`.
2. Copy binary and config:
   ```bash
   sudo mkdir -p /opt/alphamirror-watcher
   sudo chown gold:gold /opt/alphamirror-watcher
   cp target/release/evm-ws-watcher /opt/alphamirror-watcher/
   cp config.example.json /opt/alphamirror-watcher/config.json
   cp .env.example /opt/alphamirror-watcher/.env
   chmod 600 /opt/alphamirror-watcher/.env
   ```
3. Edit `/opt/alphamirror-watcher/.env` (set `EVM_WATCHER_SECRET` and optional `WS_RPC_<CHAIN>` / `HTTP_RPC_<CHAIN>` overrides for Chainstack or preferred endpoints).
4. Install and enable the systemd unit:
   ```bash
   sudo cp evm-ws-watcher.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now evm-ws-watcher
   sudo journalctl -u evm-ws-watcher -f
   curl -s http://127.0.0.1:9095/health
   ```

## Tests

```bash
cargo test
cargo clippy --all-targets -- -D warnings
```

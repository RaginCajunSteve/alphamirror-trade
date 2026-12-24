# Deploy AlphaMirror website, workers, and MirrorRouterV2

Nothing in this document is executed by CI on a pull request. The owner signs the router deployment. Do not paste private keys into chat, tickets, or the repo.

## 1. Owner deploys MirrorRouterV2 on OP Mainnet

Unsigned artifacts (no nonce, gas, or signature):

- `contracts/MirrorRouterV2.sol`
- `contracts/deploy/unsigned-deploy-tx.json`
- `contracts/deploy/constructor-args.json`

Rebuild them locally if needed:

```bash
npm run build:unsigned-router-v2
```

Constructor:

- keeper: `0xa8312762ee1BAB6015560BE773b3FbB3Ed90a946`
- SwapRouter02: `0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45` (kind 2)
- SwapRouter: `0xE592427A0AEce92De3Edee1F18E0157C05861564` (kind 1)
- WETH: `0x4200000000000000000000000000000000000006`

The owner fills nonce, gas, and fees, then signs and broadcasts from their own wallet on chain ID 10. After the receipt:

1. Confirm the new address has code.
2. Confirm `owner()`, `keeper()`, `USDC()` = `0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85`.
3. Confirm the reference pools respond to a 30-minute `observe` and that `setUserSlippageBps` is present.
4. Verify the source on Optimistic Etherscan.
5. If tokens other than USDC and WETH are allowlisted later, register a Chainlink USD feed with `setPriceFeed` before those tokens can be mirrored.

### Deployed

MirrorRouterV2 is deployed on OP Mainnet (chain ID 10).

- Address: `0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851`
- Deploy tx: `0x9eddb6b19a460b960a0becc8a04faf8e61adaabfcfe63ed1ed004570aea3b829` (success, block 161227768, 2026-12-23 2:31:53 PM ET)
- Deployer and `owner()`: `0x1A3Fb6EEbee78003d0140ebD4B46Fe0ebd22C45c`
- `keeper()`: `0xa8312762ee1BAB6015560BE773b3FbB3Ed90a946`
- `paused()`: false
- Explorer: https://optimistic.etherscan.io/address/0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851

The deploy input matched `contracts/deploy/unsigned-deploy-tx.json`, and the runtime bytecode is contained in the audited creation bytecode.

## 2. Point production at the new router

`NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2` is set to `0xe7B4Be9f4f1e06339d1565d6497628e44e6F2851` in:

- `wrangler.jsonc` → `NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2`
- `wrangler.keeper.jsonc` → `NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM_V2`

`NEXT_PUBLIC_MIRROR_ROUTER_OPTIMISM` stays the legacy event-only address `0xefe995d1f4ff06dc0cf08d1bcbdae74e5f99deb4`. The app prefers V2 when that env var is a non-zero address. Base and Arbitrum routers are unchanged.

Wrangler `vars` are runtime bindings and are not visible to `next build` in CI. Next.js only inlines a `NEXT_PUBLIC_*` read into the browser bundle when the variable is defined at build time, so `next.config.ts` loads the `NEXT_PUBLIC_*` vars from `wrangler.jsonc` into the build. Without that, the browser bundle reads an empty `process.env` and the mirror form treats every router as pending.

Users must call `setMirrorConfig` again on V2 and approve USDC/WETH to the new router. Allowances on the old router do not carry over.

## 3. Deploy the website and workers (after the PR is merged)

These commands deploy the existing Cloudflare Workers. They do not deploy the router.

```bash
# Main site (OpenNext Worker alpha-wallet-mirror) plus lowest-cost worker
npm run deploy:cf
npx wrangler deploy -c workers/lowest-cost/wrangler.lowest-cost.jsonc

# Indexer
npm run deploy:indexer

# Keeper / watcher pipeline
npm run deploy:keeper

# Support chat + jobs (needed for the WebSocket handshake fix already in this repo)
npm run deploy:support
npm run deploy:support-jobs

# Optional background workers
npm run deploy:ops-loop
npm run deploy:inbox-email
npm run deploy:billing-email
```

GitHub Actions on `main` also deploys the main app, lowest-cost worker, and indexer. Background workers deploy when `workers/` changes or when the workflow is dispatched with `deploy_background=true`.

Required GitHub secret: `CLOUDFLARE_API_TOKEN`. Keeper still needs `MIRROR_KEEPER_PRIVATE_KEY` in Cloudflare secrets; do not commit it.

## 4. pi17 failover

The `alphamirror-failover` timer and Rust crate live on pi17 (`~/alphamirror-failover`). That source is not in this repository. Pi17 discovery runs do not refresh `leaderboard-meta.scoredAt`. `GET /api/ops/indexer-failover` tells pi17 to take over when EVM scores (`evmScoredAt`, falling back to `scoredAt`) are older than 8 hours, matching `/api/status`. XRPL/TRON merges refresh `scoredAt` and do not count as an EVM rescore. When scores are older than 8 hours, the Cloudflare indexer scores the candidates already stored in KV, and the cron handler waits for that score run to finish.

`npm run deploy:indexer` reads `ETHERSCAN_API_KEY` from the environment or `.env.local`. GitHub Actions has no `.env.local`. If the key is absent, the deploy keeps the secret already stored on `alpha-wallet-indexer` and continues.

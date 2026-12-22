# Lowest-cost Worker

Keep HELIUS_API_KEY in Worker secrets. It is already set on alphamirror-lowest-cost.
Configure the Helius enhanced webhook for SWAP events on the tracked accounts with
webhookURL `https://alphamirror.trade/solana-webhook`. Set the Worker secret
HELIUS_WEBHOOK_AUTH to match the entire Helius authHeader. The Worker rejects
events without a matching header. Set SESSION_SECRET to the same secret as the
app for pending mirror reads and completion updates.

Run `node workers/lowest-cost/test.mjs` from the repository root for offline SQLite tests.
The local schema is a test fixture. It does not migrate D1. Before release, check
for existing duplicates and apply both unique indexes in schema.sql to D1.

## Leaderboard refresh

On every three-minute cron tick, this Worker runs BSC detection and then calls
`https://alphamirror.trade/api/leaderboard?window=W&refresh=1` for 30d, 90d and
180d in sequence. Each request has a 25-second timeout. A failure leaves the
remaining windows queued for the same tick. This reuses the app's cache logic
and five-minute freshness period without adding a KV binding, another cron or
a wrapper around the generated OpenNext entry point.

For an authorized release from the repository root, use
`npx wrangler deploy --config workers/lowest-cost/wrangler.lowest-cost.jsonc`.

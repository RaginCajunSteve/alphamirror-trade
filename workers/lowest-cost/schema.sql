-- Local D1 schema mirroring production D1 "alphamirror" (read from Cloudflare Dec 22, 2026).
CREATE TABLE IF NOT EXISTS pending_solana_mirrors (
  id INTEGER PRIMARY KEY,
  user_id TEXT,
  alpha_wallet TEXT,
  move_signature TEXT NOT NULL,
  scaled_amount TEXT NOT NULL,
  status TEXT,
  created_at INTEGER NOT NULL,
  executed_tx TEXT
);
CREATE TABLE IF NOT EXISTS pending_bsc_mirrors (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, alpha_wallet TEXT NOT NULL, token_in TEXT NOT NULL, token_out TEXT NOT NULL, amount_in TEXT NOT NULL, min_out TEXT NOT NULL DEFAULT '0', router TEXT NOT NULL DEFAULT '0x13f4EA83D0bd40E75C8222255bc855a974568Dd4', move_tx TEXT, detected_at INTEGER NOT NULL, status TEXT DEFAULT 'pending', executed_tx TEXT);
CREATE TABLE IF NOT EXISTS solana_moves (id INTEGER PRIMARY KEY, wallet TEXT, signature TEXT UNIQUE, type TEXT, token_in TEXT, token_out TEXT, amount_in TEXT, amount_out TEXT, timestamp INTEGER);
CREATE TABLE IF NOT EXISTS user_mirrors (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, alpha_wallet TEXT NOT NULL, chain TEXT NOT NULL, active INTEGER DEFAULT 1, caps TEXT, created_at INTEGER DEFAULT (strftime('%s','now')));

CREATE TABLE IF NOT EXISTS bsc_moves (id INTEGER PRIMARY KEY, wallet TEXT, tx_hash TEXT UNIQUE, token_in TEXT, token_out TEXT, amount_in TEXT, timestamp INTEGER);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_solana_user_sig ON pending_solana_mirrors(user_id, move_signature);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_bsc_user_tx ON pending_bsc_mirrors(user_id, move_tx);

CREATE TABLE IF NOT EXISTS bsc_scan_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_block INTEGER NOT NULL,
  updated_at INTEGER
);

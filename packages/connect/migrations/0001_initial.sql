-- One row per computer. A computer has at most one tunnel and one hostname.
CREATE TABLE IF NOT EXISTS computers (
  computer_id TEXT PRIMARY KEY,
  hostname TEXT NOT NULL UNIQUE,
  tunnel_id TEXT,
  dns_record_id TEXT,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS computers_last_seen ON computers (last_seen);
-- Single-use proof challenges (ten seconds).
CREATE TABLE IF NOT EXISTS challenges (
  challenge_id TEXT PRIMARY KEY,
  computer_id TEXT NOT NULL,
  identity_public_key TEXT NOT NULL,
  server_private_key TEXT NOT NULL,
  server_public_key TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS challenges_expires ON challenges (expires_at);
-- Fixed-window counters for per-source and per-computer limits.
CREATE TABLE IF NOT EXISTS rate_windows (
  bucket TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (bucket, window_start)
);

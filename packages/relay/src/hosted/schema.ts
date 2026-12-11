// Hosted Agent Control relay. Every row belongs to one computer
// (`computer_id`, derived from its identity public key). The relay stores
// credential hashes, public keys, recipient-wrapped session keys, admission
// receipts and bounded ciphertext attachments; never a readable transcript.
// Applied idempotently at startup (`serve --hosted`). Kept in TypeScript so
// the compiled service carries it without a separate asset.
export const HOSTED_SCHEMA = `
CREATE TABLE IF NOT EXISTS nac_computers (
  computer_id text PRIMARY KEY CHECK (computer_id ~ '^[A-Za-z0-9_-]{16}$'),
  identity_public_key text NOT NULL UNIQUE,
  account_scope text NOT NULL,
  state_version bigint NOT NULL DEFAULT 0,
  peer_revisions jsonb NOT NULL,
  media_revoked_at jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS nac_credentials (
  computer_id text NOT NULL REFERENCES nac_computers(computer_id) ON DELETE CASCADE,
  id text NOT NULL,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  role text NOT NULL CHECK (role IN ('admin', 'bridge', 'web')),
  device_id text NOT NULL,
  label text NOT NULL,
  bridges jsonb NOT NULL,
  revoked_at bigint,
  ordinal bigint NOT NULL,
  PRIMARY KEY (computer_id, id)
);
CREATE TABLE IF NOT EXISTS nac_device_keys (
  computer_id text NOT NULL REFERENCES nac_computers(computer_id) ON DELETE CASCADE,
  engine text NOT NULL,
  device_id text NOT NULL,
  public_key text NOT NULL,
  label text NOT NULL,
  PRIMARY KEY (computer_id, engine, device_id)
);
CREATE TABLE IF NOT EXISTS nac_session_keys (
  computer_id text NOT NULL REFERENCES nac_computers(computer_id) ON DELETE CASCADE,
  engine text NOT NULL,
  session_id text NOT NULL,
  bridge_id text NOT NULL,
  revisions jsonb NOT NULL,
  PRIMARY KEY (computer_id, engine, session_id)
);
CREATE TABLE IF NOT EXISTS nac_operations (
  computer_id text NOT NULL REFERENCES nac_computers(computer_id) ON DELETE CASCADE,
  namespace text NOT NULL,
  operation_id text NOT NULL,
  admitted_at bigint NOT NULL,
  PRIMARY KEY (computer_id, namespace, operation_id)
);
CREATE TABLE IF NOT EXISTS nac_media (
  id uuid PRIMARY KEY,
  computer_id text NOT NULL REFERENCES nac_computers(computer_id) ON DELETE CASCADE,
  engine text NOT NULL,
  bridge_id text NOT NULL,
  owner_id text NOT NULL,
  capability_hash text NOT NULL CHECK (capability_hash ~ '^[a-f0-9]{64}$'),
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  size integer NOT NULL,
  bytes bytea NOT NULL
);
CREATE INDEX IF NOT EXISTS nac_media_computer ON nac_media (computer_id, expires_at);
CREATE INDEX IF NOT EXISTS nac_media_expiry ON nac_media (expires_at);
`;

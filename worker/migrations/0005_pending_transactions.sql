CREATE TABLE IF NOT EXISTS pending_transactions (
  hash TEXT PRIMARY KEY NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT,
  nonce TEXT NOT NULL,
  gas_limit TEXT NOT NULL,
  max_fee_per_gas TEXT,
  max_priority_fee_per_gas TEXT,
  gas_price TEXT,
  value TEXT NOT NULL,
  input TEXT NOT NULL,
  envelope TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

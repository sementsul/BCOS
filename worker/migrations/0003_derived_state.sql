CREATE TABLE IF NOT EXISTS derived_state_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  state_schema INTEGER NOT NULL,
  vm_version INTEGER NOT NULL,
  logical_block_number INTEGER NOT NULL,
  checkpoint_block_number INTEGER NOT NULL,
  checkpoint_block_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS derived_transactions (
  hash TEXT PRIMARY KEY NOT NULL,
  block_number INTEGER NOT NULL,
  transaction_index INTEGER NOT NULL,
  sender TEXT NOT NULL,
  recipient TEXT,
  nonce TEXT NOT NULL,
  gas_limit TEXT NOT NULL,
  gas_used TEXT NOT NULL,
  effective_gas_price TEXT NOT NULL,
  value TEXT NOT NULL,
  input TEXT NOT NULL,
  status INTEGER NOT NULL CHECK (status IN (0, 1)),
  receipt_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS derived_receipts (
  transaction_hash TEXT PRIMARY KEY NOT NULL,
  block_number INTEGER NOT NULL,
  block_hash TEXT NOT NULL,
  status INTEGER NOT NULL CHECK (status IN (0, 1)),
  receipt_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS derived_blocks (
  block_number INTEGER PRIMARY KEY NOT NULL,
  block_hash TEXT NOT NULL,
  parent_hash TEXT NOT NULL,
  block_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS derived_transactions_by_block
  ON derived_transactions (block_number, transaction_index);

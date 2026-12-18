CREATE TABLE IF NOT EXISTS indexer_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  chain_id INTEGER NOT NULL,
  contract_address TEXT NOT NULL,
  start_block INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS indexer_checkpoints (
  block_number INTEGER PRIMARY KEY NOT NULL,
  block_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inbox_events (
  transaction_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  block_hash TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('artifact_chunk', 'transaction', 'snapshot')),
  event_key TEXT NOT NULL,
  event_data TEXT NOT NULL,
  PRIMARY KEY (transaction_hash, log_index)
);

CREATE INDEX IF NOT EXISTS inbox_events_by_type_and_key
  ON inbox_events (event_type, event_key, block_number, log_index);

CREATE INDEX IF NOT EXISTS inbox_events_by_block
  ON inbox_events (block_number, log_index, transaction_hash);

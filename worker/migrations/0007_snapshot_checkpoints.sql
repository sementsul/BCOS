-- Snapshot checkpoints: anchored state roots from StateSnapshotAnchored events.
-- The state_root is the canonical Merkle state root of the derived chain at
-- the given checkpoint block. When BSC anchoring confirms a snapshot, it
-- is stored here so that divergence can be detected against the derived result.
CREATE TABLE IF NOT EXISTS snapshot_checkpoints (
  block_number      INTEGER PRIMARY KEY,
  block_hash        TEXT    NOT NULL,
  transaction_hash TEXT    NOT NULL,
  state_root        TEXT    NOT NULL,
  created_at        TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Index for finding the latest anchored snapshot at or before a given block.
CREATE INDEX IF NOT EXISTS idx_snapshot_checkpoints_block_number
  ON snapshot_checkpoints (block_number DESC);

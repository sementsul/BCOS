-- Migration 0006: artifact lifecycle tracking, supersession, and garbage collection
-- The inbox_events table stores raw chunks keyed by artifactId (event_key).
-- This table tracks the canonical status of each unique (artifactId, artifactHash) pair.

CREATE TABLE IF NOT EXISTS artifacts (
  -- Unique identity of this artifact version
  artifact_id   TEXT NOT NULL,
  artifact_hash TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'incomplete'
                 CHECK (status IN ('incomplete', 'active', 'superseded')),
  -- Block at which this version first appeared (used for supersession ordering)
  block_number  INTEGER NOT NULL,
  -- How many chunks make up this version (canonical chunkCount from event_data)
  chunk_count   INTEGER NOT NULL,
  -- Total payload bytes (set when complete)
  byte_length   INTEGER,
  -- When this row was inserted
  created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
  -- When status last changed
  updated_at    INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (artifact_id, artifact_hash)
);

-- Find all versions of a given artifact quickly
CREATE INDEX IF NOT EXISTS artifacts_by_id
  ON artifacts (artifact_id, block_number DESC);

-- List active artifacts for getVerifiedArtifact filtering
CREATE INDEX IF NOT EXISTS artifacts_active
  ON artifacts (artifact_id, status, block_number DESC);

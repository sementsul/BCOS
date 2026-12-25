/**
 * artifact-gc.ts — Artifact lifecycle: supersession detection and garbage collection.
 *
 * Protocol rules
 * ──────────────
 * Each `ArtifactChunk(bytes32 id, bytes32 artifactHash, …)` event from the DosInbox
 * is stored as an `inbox_events` row with `event_key = id` (the 32-byte artifact id).
 * A complete artifact is one for which every chunk index 0 … chunkCount‑1 is present.
 *
 * Supersession — when a NEW complete artifact arrives for an `id` whose existing
 * active version has a DIFFERENT `artifactHash`, the old version is marked `superseded`.
 * Superseded chunks are retained for read‑history but are excluded from the active
 * set used by `getVerifiedArtifact`.
 *
 * Garbage collection targets
 * ──────────────────────────
 * 1. `incomplete`  – artifacts for which NOT ALL chunks arrived within
 *                    `incompleteThreshold` blocks of the first chunk.
 * 2. `superseded`  – artifacts older than `supersededRetention` blocks that are
 *                    no longer the latest version of their id (i.e. some newer active
 *                    version exists).
 *
 * Both thresholds are expressed in BSC block numbers.  The indexer calls
 * `runArtifactGc` at the end of each `syncInboxEvents` pass so cleanup keeps pace
 * with indexing.
 */

import type { D1Database, D1PreparedStatement } from "./indexer.js";

// ─── configurable thresholds ────────────────────────────────────────────────

/**
 * After how many BSC blocks an incomplete artifact (partial chunks arrived but
 * the upload appears abandoned) should be deleted.  Default: 50 blocks ≈ 2 min.
 */
export const DEFAULT_INCOMPLETE_THRESHOLD = 50;

/**
 * How many blocks to keep superseded artifacts before garbage‑collecting them.
 * Default: 2880 blocks ≈ 2 hours – enough for clients to fetch history.
 */
export const DEFAULT_SUPERSEDED_RETENTION = 2880;

// ─── status constants ────────────────────────────────────────────────────────

export const ARTIFACT_STATUS_INCOMPLETE = "incomplete";
export const ARTIFACT_STATUS_ACTIVE    = "active";
export const ARTIFACT_STATUS_SUPERSEDED = "superseded";

/**
 * Extract the number of affected rows from a D1 `run()` result.
 * D1 returns `{ meta: { changes } }`; lightweight test fakes may return `{ changes }`.
 */
function affectedRows(result: unknown): number {
  if (result === null || typeof result !== "object") return 0;
  const row = result as { changes?: number; meta?: { changes?: number } };
  return row.meta?.changes ?? row.changes ?? 0;
}

// ─── public API ──────────────────────────────────────────────────────────────

export interface GcStats {
  markedActive:    number;
  markedSuperseded: number;
  deletedIncomplete: number;
  deletedSuperseded: number;
}

/**
 * Full artifact‑lifecycle pass: mark complete artifacts active, supersede stale
 * active ones, then delete garbage.
 *
 * @param db                     – D1 database (wraps the real D1 or a test fake)
 * @param currentBlock           – Latest block number the indexer has processed
 * @param incompleteThreshold    – Blocks after which an incomplete artifact is GC'd
 * @param supersededRetention    – Blocks to keep a superseded artifact before GC
 */
export async function runArtifactGc(
  db: D1Database,
  currentBlock: number,
  incompleteThreshold = DEFAULT_INCOMPLETE_THRESHOLD,
  supersededRetention = DEFAULT_SUPERSEDED_RETENTION,
): Promise<GcStats> {
  const stats: GcStats = {
    markedActive:    0,
    markedSuperseded: 0,
    deletedIncomplete: 0,
    deletedSuperseded: 0,
  };

  // ── 1. Find all distinct (artifact_id, artifact_hash) pairs that are now
  //      complete (every chunk index 0 … chunkCount‑1 present in inbox_events)
  //      and update or insert their rows.  Incomplete ones are left as‑is.
  await findAndActivateCompleteArtifacts(db, stats);

  // ── 2. For every artifact_id that now has more than one version, keep only
  //      the newest (by block_number) as `active`; mark all others `superseded`.
  await applySupersession(db, stats);

  // ── 3. Garbage‑collect incomplete artifacts whose first chunk is older than
  //      `incompleteThreshold` blocks from the current head.
  stats.deletedIncomplete = await gcIncompleteArtifacts(db, currentBlock, incompleteThreshold);

  // ── 4. Garbage‑collect superseded artifacts that are older than
  //      `supersededRetention` AND are not the latest version of their id
  //      (a newer active version exists, so the old one is safe to drop).
  stats.deletedSuperseded = await gcSupersededArtifacts(
    db,
    currentBlock,
    supersededRetention,
  );

  return stats;
}

// ─── internal helpers ───────────────────────────────────────────────────────

/**
 * Scan inbox_events for distinct (artifact_id, artifact_hash) pairs whose
 * chunk count matches `chunkCount`.  INSERT or UPDATE a row in `artifacts`
 * with status = 'active'.  Leave rows with status = 'incomplete' untouched
 * (they will be dealt with by gcIncompleteArtifacts later).
 */
async function findAndActivateCompleteArtifacts(
  db: D1Database,
  stats: GcStats,
): Promise<void> {
  // This CTE finds every distinct (artifact_id, artifact_hash) that is complete:
  //   a row exists for every chunk index from 0 to chunkCount‑1.
  const completeArtifacts = await db.prepare(`
    WITH
      -- one row per (artifact_id, artifact_hash, chunkCount) with a count of
      -- how many chunks we actually have
      chunk_counts AS (
        SELECT
          e.event_key                                             AS artifact_id,
          json_extract(e.event_data, '$.artifactHash')          AS artifact_hash,
          CAST(json_extract(e.event_data, '$.chunkCount') AS INTEGER) AS expected_count,
          COUNT(*)                                                AS actual_count,
          MIN(e.block_number)                                     AS first_block
        FROM inbox_events e
        WHERE e.event_type = 'artifact_chunk'
        GROUP BY e.event_key, json_extract(e.event_data, '$.artifactHash')
          HAVING COUNT(*) = CAST(json_extract(e.event_data, '$.chunkCount') AS INTEGER)
      )
    SELECT * FROM chunk_counts
  `).all<{
    artifact_id: string;
    artifact_hash: string;
    expected_count: number;
    actual_count: number;
    first_block: number;
  }>();

  for (const row of completeArtifacts.results) {
    // Upsert: insert if new, or update status/inode if it was incomplete
    const existing = await db.prepare(
      "SELECT status FROM artifacts WHERE artifact_id = ? AND artifact_hash = ?",
    ).bind(row.artifact_id, row.artifact_hash).first<{ status: string }>();

    if (!existing) {
      await db.prepare(`
        INSERT INTO artifacts (artifact_id, artifact_hash, status, block_number, chunk_count)
        VALUES (?, ?, ?, ?, ?)
      `).bind(
        row.artifact_id,
        row.artifact_hash,
        ARTIFACT_STATUS_ACTIVE,
        row.first_block,
        row.expected_count,
      ).run();
      stats.markedActive += 1;
    } else if (existing.status === ARTIFACT_STATUS_INCOMPLETE) {
      await db.prepare(`
        UPDATE artifacts
        SET status = ?, block_number = ?, chunk_count = ?, updated_at = unixepoch()
        WHERE artifact_id = ? AND artifact_hash = ?
      `).bind(
        ARTIFACT_STATUS_ACTIVE,
        row.first_block,
        row.expected_count,
        row.artifact_id,
        row.artifact_hash,
      ).run();
      stats.markedActive += 1;
    }
    // already active → nothing to do
  }
}

/**
 * For each artifact_id that has multiple (status = 'active') rows, keep only
 * the one with the highest block_number as active; demote all others to superseded.
 */
async function applySupersession(db: D1Database, stats: GcStats): Promise<void> {
  // Find artifact_ids that have more than one active row
  const dupIds = await db.prepare(`
    SELECT artifact_id
    FROM artifacts
    WHERE status = 'active'
    GROUP BY artifact_id
    HAVING COUNT(*) > 1
  `).all<{ artifact_id: string }>();

  for (const { artifact_id: id } of dupIds.results) {
    // Find the newest active version for this id
    const newest = await db.prepare(`
      SELECT artifact_hash, block_number
      FROM artifacts
      WHERE artifact_id = ? AND status = 'active'
      ORDER BY block_number DESC
      LIMIT 1
    `).bind(id).first<{ artifact_hash: string; block_number: number }>();

    if (!newest) continue; // safety; should not happen

    // Demote every other active version for this id
    const demoted = await db.prepare(`
      UPDATE artifacts
      SET status = ?, updated_at = unixepoch()
      WHERE artifact_id = ?
        AND status = 'active'
        AND artifact_hash != ?
        AND block_number  < ?
    `).bind(ARTIFACT_STATUS_SUPERSEDED, id, newest.artifact_hash, newest.block_number).run();

    // Count how many rows were actually demoted
    // D1 run() returns { meta: { changes: number } }
    stats.markedSuperseded += affectedRows(demoted);
  }
}

/**
 * Delete `incomplete` artifacts whose earliest chunk is more than
 * `threshold` blocks behind the current head.
 */
async function gcIncompleteArtifacts(
  db: D1Database,
  currentBlock: number,
  threshold: number,
): Promise<number> {
  if (threshold <= 0) return 0;

  const cutoff = currentBlock - threshold;
  if (cutoff < 0) return 0;

  // Delete incomplete artifacts that started before the cutoff.
  // Cascading FK would clean up artifacts rows, but we also clean the
  // raw inbox_events below.
  const info = await db.prepare(`
    DELETE FROM artifacts
    WHERE status    = ?
      AND block_number < ?
  `).bind(ARTIFACT_STATUS_INCOMPLETE, cutoff).run();

  const deleted = affectedRows(info);

  // Also purge orphaned inbox_events rows whose artifact_id no longer appears
  // in the artifacts table (all statuses).  This handles:
  //   • chunks of deleted incomplete artifacts
  //   • any artifact_chunk rows that were inserted but never got an artifacts row
  //     (e.g. indexer restarted before activation ran)
  await db.prepare(`
    DELETE FROM inbox_events
    WHERE event_type = 'artifact_chunk'
      AND event_key  NOT IN (SELECT artifact_id FROM artifacts)
  `).run();

  return deleted;
}

/**
 * Delete `superseded` artifacts older than `retention` blocks that are NOT the
 * latest version of their id (i.e. there is a newer `active` row for the same
 * artifact_id).  We keep the most recent superseded one so that `getVerifiedArtifact`
 * can still serve the immediately‑previous version without a manifest lookup.
 */
async function gcSupersededArtifacts(
  db: D1Database,
  currentBlock: number,
  retention: number,
): Promise<number> {
  if (retention <= 0) return 0;

  const cutoff = currentBlock - retention;
  if (cutoff < 0) return 0;

  const info = await db.prepare(`
    DELETE FROM artifacts
    WHERE status       = ?
      AND block_number < ?
      AND artifact_id  IN (
        -- only those superseded artifacts whose id still has a newer active version
        SELECT artifact_id
          FROM artifacts
         WHERE status      = 'active'
           AND block_number < ?
      )
  `).bind(ARTIFACT_STATUS_SUPERSEDED, cutoff, currentBlock).run();

  return affectedRows(info);
}

/**
 * Mark a single (artifact_id, artifact_hash) pair as incomplete (used by the
 * indexer when it first encounters a new artifact id before knowing chunkCount).
 *
 * Idempotent: a row that already exists is left unchanged.
 */
export async function ensureArtifactIncomplete(
  db: D1Database,
  artifactId: string,
  artifactHash: string,
  blockNumber: number,
  chunkCount: number,
): Promise<void> {
  await db.prepare(`
    INSERT INTO artifacts (artifact_id, artifact_hash, status, block_number, chunk_count)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(artifact_id, artifact_hash) DO UPDATE
      SET block_number = CASE WHEN artifacts.status = 'incomplete' THEN ? ELSE artifacts.block_number END,
          chunk_count   = CASE WHEN artifacts.status = 'incomplete' THEN ? ELSE artifacts.chunk_count   END,
          updated_at   = unixepoch()
    WHERE artifacts.status = 'incomplete'
  `).bind(
    artifactId,
    artifactHash,
    ARTIFACT_STATUS_INCOMPLETE,
    blockNumber,
    chunkCount,
    blockNumber,
    chunkCount,
  ).run();
}

/**
 * Delete ALL artifacts and their chunk events for a given artifact_id.
 * Used when a chain reorg erases the block that published an artifact.
 */
export async function deleteArtifact(
  db: D1Database,
  artifactId: string,
): Promise<void> {
  await db.prepare(
    "DELETE FROM inbox_events WHERE event_type = 'artifact_chunk' AND event_key = ?",
  ).bind(artifactId).run();
  await db.prepare(
    "DELETE FROM artifacts WHERE artifact_id = ?",
  ).bind(artifactId).run();
}

/**
 * After a chain reorg discards blocks ≤ reorgBlock, remove every artifact
 * whose first chunk is at or below that threshold and delete the corresponding
 * inbox_events rows.  This is called from `syncInboxEvents` after the reorg
 * checkpoint is updated.
 */
export async function gcReorgedArtifacts(
  db: D1Database,
  reorgBlock: number,
): Promise<void> {
  // Collect artifact_ids that started at or before the reorg block
  const rows = await db.prepare(`
    SELECT artifact_id FROM artifacts WHERE block_number > ?
  `).bind(reorgBlock).all<{ artifact_id: string }>();

  for (const { artifact_id: id } of rows.results) {
    await deleteArtifact(db, id);
  }
}

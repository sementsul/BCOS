import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { handleRequest } from "../dist/index.js";
import { syncInboxEvents } from "../dist/indexer.js";
import { runArtifactGc, ensureArtifactIncomplete, gcReorgedArtifacts } from "../dist/artifact-gc.js";

// Reuse constants from indexer.test.js
const CONTRACT = "0x2222222222222222222222222222222222222222";
const ARTIFACT_ID_V1 = `0x${"a".repeat(64)}`;
const ARTIFACT_HASH_V1 = `0x${"b".repeat(64)}`;
const ARTIFACT_HASH_V2 = `0x${"c".repeat(64)}`;
const ARTIFACT_ID_OTHER = `0x${"e".repeat(64)}`;

// ─────────────────────────────────────────────────────────────────────────────
// makeFakeD1() — SQLite-backed D1 fake for artifact-gc tests.
//
// All `artifacts` queries are proxied to a real in-memory SQLite database
// (node:sqlite), eliminating every hand-written query-string parser.
// All other tables (inbox_events, accounts, etc.) stay in Maps.
// ─────────────────────────────────────────────────────────────────────────────
function makeFakeD1() {
  // ── Real SQLite for the `artifacts` table ──────────────────────────────
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE artifacts (
      artifact_id   TEXT NOT NULL,
      artifact_hash TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'incomplete'
                    CHECK (status IN ('incomplete','active','superseded')),
      block_number  INTEGER NOT NULL,
      chunk_count   INTEGER NOT NULL,
      byte_length   INTEGER,
      created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at    INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (artifact_id, artifact_hash)
    );
    CREATE INDEX IF NOT EXISTS artifacts_by_id
      ON artifacts (artifact_id, block_number DESC);
    CREATE INDEX IF NOT EXISTS artifacts_active
      ON artifacts (artifact_id, status, block_number DESC);

    CREATE TABLE IF NOT EXISTS indexer_checkpoints (
      block_number INTEGER PRIMARY KEY NOT NULL,
      block_hash   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS inbox_events (
      transaction_hash TEXT NOT NULL,
      log_index        INTEGER NOT NULL,
      block_number     INTEGER NOT NULL,
      block_hash       TEXT NOT NULL,
      event_type       TEXT NOT NULL
                      CHECK (event_type IN ('artifact_chunk','transaction','snapshot')),
      event_key        TEXT NOT NULL,
      event_data       TEXT NOT NULL,
      PRIMARY KEY (transaction_hash, log_index)
    );
    CREATE INDEX IF NOT EXISTS inbox_events_by_type_key
      ON inbox_events (event_type, event_key, block_number, log_index);
    CREATE INDEX IF NOT EXISTS inbox_events_by_block
      ON inbox_events (block_number, log_index, transaction_hash);
  `);

  // Map-based stores for everything else (backward-compatible with original tests).
  const checkpoints      = new Map();
  const accounts         = new Map();
  const storage          = new Map();
  const replayGenesisAcc = new Map();
  const replayGenesisStg = new Map();
  let   derivedMeta      = null;
  const derivedTxs       = new Map();
  const derivedRcts      = new Map();
  const derivedBlocks    = new Map();

  // ── inbox_events — direct SQLite (no Map duplication) ─────────────────
  // All writes go directly to the inbox_events table so that
  // db.prepare("SELECT FROM inbox_events ...") in artifact-gc.ts finds them.
  const events = new Proxy(Object.assign(Object.create(null), {
    get size() {
      return sqlite.prepare("SELECT COUNT(*) AS n FROM inbox_events").get().n;
    },
    has(key) {
      const [txHash, logIdx] = key.split(":");
      return sqlite.prepare(
        "SELECT 1 FROM inbox_events WHERE transaction_hash=? AND log_index=?"
      ).get(txHash, Number(logIdx)) !== undefined;
    },
    get(key) {
      const [txHash, logIdx] = key.split(":");
      return sqlite.prepare(
        "SELECT * FROM inbox_events WHERE transaction_hash=? AND log_index=?"
      ).get(txHash, Number(logIdx)) ?? null;
    },
    set(key, value) {
      const [txHash, logIdx] = key.split(":");
      sqlite.prepare(
        "INSERT OR REPLACE INTO inbox_events" +
        " (transaction_hash,log_index,block_number,block_hash,event_type,event_key,event_data)" +
        " VALUES (?,?,?,?,?,?,?)"
      ).run(
        txHash,
        Number(logIdx),
        value.block_number,
        value.block_hash ?? null,
        value.event_type ?? null,
        value.event_key ?? null,
        typeof value === "string" ? value : value.event_data ?? JSON.stringify(value),
      );
      return events;
    },
    delete(key) {
      const [txHash, logIdx] = key.split(":");
      sqlite.prepare(
        "DELETE FROM inbox_events WHERE transaction_hash=? AND log_index=?"
      ).run(txHash, Number(logIdx));
      return true;
    },
    clear() {
      sqlite.exec("DELETE FROM inbox_events");
    },
  }), { get: (t, p) => Reflect.get(t, p) });

  // ── Artifact helpers (SQLite-backed) ─────────────────────────────────────

  /** Insert an artifact row into the SQLite store. */
  function insertArtifact(artifactId, artifactHash, status, blockNumber, chunkCount, byteLength = null) {
    sqlite.exec(`
      INSERT OR REPLACE INTO artifacts
        (artifact_id, artifact_hash, status, block_number, chunk_count, byte_length, created_at, updated_at)
      VALUES
        ('${artifactId}', '${artifactHash}', '${status}', ${blockNumber}, ${chunkCount}, ${
          byteLength !== null ? byteLength : "NULL"
        }, unixepoch(), unixepoch())
    `);
  }

  /** Returns the row for (artifactId, artifactHash) or null. */
  function getArtifact(artifactId, artifactHash) {
    const row = sqlite
      .prepare("SELECT * FROM artifacts WHERE artifact_id = ? AND artifact_hash = ?")
      .get(artifactId, artifactHash);
    return row ?? null;
  }

  /** Map-like `.has(key)` where key is `${artifact_id}:${artifact_hash}`. */
  function hasArtifact(key) {
    const [id, hash] = key.split(":");
    return (
      sqlite
        .prepare("SELECT 1 FROM artifacts WHERE artifact_id = ? AND artifact_hash = ?")
        .get(id, hash) !== undefined
    );
  }

  /** Map-like `.get(key)`. */
  function artifactGet(key) {
    const [id, hash] = key.split(":");
    return getArtifact(id, hash);
  }

  /** Total artifact count. */
  function artifactSize() {
    return sqlite.prepare("SELECT COUNT(*) AS n FROM artifacts").get().n;
  }

  /** Clear all artifact rows (without destroying the table). */
  function artifactClear() {
    sqlite.exec("DELETE FROM artifacts");
  }

  // ── D1-compatible prepare() ─────────────────────────────────────────────
  function sqliteStmt(sql) {
    const clean = sql.trim();
    const stmt = sqlite.prepare(clean);
    let bound = [];
    return {
      query: clean,
      bind(...v) { bound = v; return this; },
      all(...v) { const p = v.length ? v : bound; return { results: stmt.all(...p) }; },
      first(...v) { const p = v.length ? v : bound; return stmt.get(...p) ?? null; },
      run(...v) {
        const p = v.length ? v : bound;
        const info = stmt.run(...p);
        return Promise.resolve({ meta: { changes: Number(info.changes) } });
      },
    };
  }

  // ── Sorted checkpoints helper ────────────────────────────────────────────
  function sortedCps() {
    return [...checkpoints.values()].sort((l, r) => r.block_number - l.block_number);
  }

  // ── Master D1-like db object ──────────────────────────────────────────────
  const db = {
    config: null,
    checkpoints,
    events,
    accounts,
    storage,
    replayGenesisAccounts: replayGenesisAcc,
    replayGenesisStorage:   replayGenesisStg,
    derivedMeta,
    derivedTransactions: derivedTxs,
    derivedReceipts:     derivedRcts,
    derivedBlocks:        derivedBlocks,

    /**
     * Artifact Map-like view backed by SQLite.
     * Allows: .get(key), .has(key), .size, .clear()
     * Use insertArtifact(...) to seed data in tests.
     */
    artifacts: {
      get:    artifactGet,
      has:    hasArtifact,
      size:   { get() { return artifactSize(); } },
      clear:  artifactClear,
      set(artifactId, artifactHash, status, blockNumber, chunkCount, byteLength) {
        insertArtifact(artifactId, artifactHash, status, blockNumber, chunkCount, byteLength);
      },
    },

    prepare(sql) {
      return sqliteStmt(sql);
    },

    async batch(statements) {
      // Snapshot Maps for all-or-nothing rollback.
      const snapCheckpoints = new Map(checkpoints);
      const snapAccounts    = new Map(accounts);
      const snapDerivedMeta = derivedMeta;
      const preEvents = sqlite.prepare("SELECT * FROM inbox_events").all();
      try {
        for (const s of statements) {
          const sql  = s.query ?? s.sql;
          const vals = s.values ?? [];
          await this.prepare(sql).bind(...vals).run();
        }
        return [];
      } catch (e) {
        checkpoints.clear(); for (const [k, v] of snapCheckpoints) checkpoints.set(k, v);
        accounts.clear();    for (const [k, v] of snapAccounts)    accounts.set(k, v);
        derivedMeta = snapDerivedMeta;
        // Restore inbox_events from pre-snapshot.
        sqlite.exec("DELETE FROM inbox_events");
        for (const row of preEvents) {
          sqlite.prepare(
            "INSERT INTO inbox_events" +
            " (transaction_hash,log_index,block_number,block_hash,event_type,event_key,event_data)" +
            " VALUES (?,?,?,?,?,?,?)"
          ).run(
            row.transaction_hash, row.log_index, row.block_number,
            row.block_hash, row.event_type, row.event_key, row.event_data,
          );
        }
        throw e;
      }
    },
  };

  return db;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers (unchanged — inbox_events still use Maps)
// ─────────────────────────────────────────────────────────────────────────────
function makeArtifactEvent(artifactId, artifactHash, chunkIndex, chunkCount, blockNumber, txHash) {
  const event_data = JSON.stringify({
    artifactHash, chunkIndex, chunkCount,
    data: `0x${"ab".repeat(chunkIndex + 1)}`,
  });
  return {
    transaction_hash: txHash ?? `0x${"1".repeat(64)}`,
    log_index:        chunkIndex,
    block_number:     blockNumber,
    block_hash:       `0x${blockNumber.toString(16).padStart(64, "0")}`,
    event_type:       "artifact_chunk",
    event_key:        artifactId,
    event_data,
  };
}

function createEnv(db) {
  return {
    DB:                  db,
    BSC_RPC_URL:         "https://bsc-rpc.example/",
    BSC_CHAIN_ID:        "97",
    DOS_INBOX_ADDRESS:   CONTRACT,
    BSC_START_BLOCK:     "10",
    BSC_CONFIRMATIONS:   "5",
    BSC_MAX_BLOCKS_PER_SYNC: "20",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

test("runArtifactGc: no artifacts — returns empty stats", async () => {
  const db = makeFakeD1();
  const stats = await runArtifactGc(db, 200);
  assert.deepEqual(stats, {
    markedActive: 0, markedSuperseded: 0,
    deletedIncomplete: 0, deletedSuperseded: 0,
  });
});

test("runArtifactGc: activates complete single-version artifact", async () => {
  const db = makeFakeD1();
  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 2, 50, "0x11"));
  db.events.set("tx1:1", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 1, 2, 51, "0x11"));
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, "incomplete", 50, 2);

  const stats = await runArtifactGc(db, 60);

  assert.equal(stats.markedActive, 1);
  assert.equal(
    db.artifacts.get(`${ARTIFACT_ID_V1}:${ARTIFACT_HASH_V1}`)?.status,
    "active",
  );
});

test("runArtifactGc: incomplete artifact (missing chunks) is NOT activated", async () => {
  const db = makeFakeD1();
  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 2, 50, "0x11"));
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, "incomplete", 50, 2);

  const stats = await runArtifactGc(db, 60);

  assert.equal(stats.markedActive, 0);
  assert.equal(
    db.artifacts.get(`${ARTIFACT_ID_V1}:${ARTIFACT_HASH_V1}`)?.status,
    "incomplete",
  );
});

test("runArtifactGc: supersedes older active when newer complete artifact arrives", async () => {
  const db = makeFakeD1();
  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 2, 50, "0x11"));
  db.events.set("tx1:1", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 1, 2, 51, "0x11"));
  db.events.set("tx2:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V2, 0, 2, 60, "0x22"));
  db.events.set("tx2:1", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V2, 1, 2, 61, "0x22"));
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, "active",    50, 2);
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V2, "incomplete", 60, 2);

  const stats = await runArtifactGc(db, 70);

  assert.equal(stats.markedActive, 1);
  assert.equal(stats.markedSuperseded, 1);
  assert.equal(
    db.artifacts.get(`${ARTIFACT_ID_V1}:${ARTIFACT_HASH_V1}`)?.status,
    "superseded",
  );
  assert.equal(
    db.artifacts.get(`${ARTIFACT_ID_V1}:${ARTIFACT_HASH_V2}`)?.status,
    "active",
  );
});

test("runArtifactGc: superseded artifact chunks remain in inbox_events (active preservation)", async () => {
  const db = makeFakeD1();
  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 2, 50, "0x11"));
  db.events.set("tx1:1", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 1, 2, 51, "0x11"));
  db.events.set("tx2:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V2, 0, 2, 60, "0x22"));
  db.events.set("tx2:1", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V2, 1, 2, 61, "0x22"));
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, "active",    50, 2);
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V2, "incomplete", 60, 2);

  await runArtifactGc(db, 70);

  assert.ok(db.events.get("tx1:0"), "V1 chunk 0 must remain in inbox_events");
  assert.ok(db.events.get("tx1:1"), "V1 chunk 1 must remain in inbox_events");
});

test("runArtifactGc: deletes incomplete artifacts below threshold", async () => {
  const db = makeFakeD1();
  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 3, 30, "0x11"));
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, "incomplete", 30, 3);

  const stats = await runArtifactGc(db, 100);

  assert.equal(stats.deletedIncomplete, 1);
  assert.equal(db.artifacts.has(`${ARTIFACT_ID_V1}:${ARTIFACT_HASH_V1}`), false);
  assert.equal(db.events.has("tx1:0"), false, "orphaned chunk must also be deleted");
});

test("runArtifactGc: retains incomplete artifacts at or above threshold", async () => {
  const db = makeFakeD1();
  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 3, 55, "0x11"));
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, "incomplete", 55, 3);

  const stats = await runArtifactGc(db, 60);

  assert.equal(stats.deletedIncomplete, 0);
  assert.equal(
    db.artifacts.has(`${ARTIFACT_ID_V1}:${ARTIFACT_HASH_V1}`),
    true,
    "incomplete at ≥threshold must be kept",
  );
});

test("runArtifactGc: deletes superseded artifacts below retention threshold", async () => {
  const db = makeFakeD1();
  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 2, 40, "0x11"));
  db.events.set("tx1:1", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 1, 2, 41, "0x11"));
  db.events.set("tx2:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V2, 0, 2, 60, "0x22"));
  db.events.set("tx2:1", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V2, 1, 2, 61, "0x22"));
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, "superseded", 40, 2);
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V2, "active",     60, 2);

  // retention=50 → keep blocks ≥ currentBlock-50 = 50 → block-40 is below → deleted
  const stats = await runArtifactGc(db, 100, 100, 50);

  assert.equal(stats.deletedSuperseded, 1);
  assert.equal(db.artifacts.has(`${ARTIFACT_ID_V1}:${ARTIFACT_HASH_V1}`), false);
  assert.ok(db.events.get("tx2:0"), "active chunks must be preserved");
});

test("runArtifactGc: retains superseded artifact if newer active version is within retention", async () => {
  const db = makeFakeD1();
  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 2, 40, "0x11"));
  db.events.set("tx1:1", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 1, 2, 41, "0x11"));
  db.events.set("tx2:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V2, 0, 2, 45, "0x22"));
  db.events.set("tx2:1", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V2, 1, 2, 46, "0x22"));
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, "superseded", 40, 2);
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V2, "active",     45, 2);

  // retention=50, currentBlock=70 → keep blocks ≥ 20 → block-40 is above → kept
  const stats = await runArtifactGc(db, 70, 100, 50);

  assert.equal(stats.deletedSuperseded, 0);
  assert.equal(
    db.artifacts.has(`${ARTIFACT_ID_V1}:${ARTIFACT_HASH_V1}`),
    true,
    "superseded within retention must be kept",
  );
});

test("gcReorgedArtifacts: deletes artifacts whose block_number > reorgBlock", async () => {
  const db = makeFakeD1();
  // Artifact at block 30 — block_number (30) > reorgBlock (20)? No → kept.
  // Artifact at block 50 — block_number (50) > reorgBlock (20)? Yes → deleted.
  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 2, 30, "0x11"));
  db.events.set("tx1:1", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 1, 2, 31, "0x11"));
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, "active", 30, 2);

  // Also add an artifact at block 50 (should be deleted)
  db.artifacts.set(ARTIFACT_ID_OTHER, ARTIFACT_HASH_V1, "active", 50, 2);

  await gcReorgedArtifacts(db, 20);

  // block 30 ≤ 20? No (30 > 20) → deleted.
  // block 50 ≤ 20? No (50 > 20) → deleted.
  // Both artifacts should be gone (since 30 > 20 and 50 > 20).
  assert.equal(
    db.artifacts.has(`${ARTIFACT_ID_V1}:${ARTIFACT_HASH_V1}`),
    false,
    "artifact with block_number > reorgBlock must be deleted",
  );
  assert.equal(
    db.artifacts.has(`${ARTIFACT_ID_OTHER}:${ARTIFACT_HASH_V1}`),
    false,
  );
});

test("gcReorgedArtifacts: retains artifacts with block_number ≤ reorgBlock", async () => {
  const db = makeFakeD1();
  // Artifact at block 10 — block_number (10) ≤ reorgBlock (20)? Yes → kept.
  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 2, 10, "0x11"));
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, "active", 10, 2);

  await gcReorgedArtifacts(db, 20);

  assert.ok(
    db.artifacts.has(`${ARTIFACT_ID_V1}:${ARTIFACT_HASH_V1}`),
    "artifact with block_number ≤ reorgBlock must be kept",
  );
  assert.ok(db.events.get("tx1:0"), "post-reorg chunks must be preserved");
});

test("ensureArtifactIncomplete: inserts new artifact row", async () => {
  const db = makeFakeD1();
  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 2, 50, "0x11"));

  await ensureArtifactIncomplete(db, ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 50, 2);

  const row = db.artifacts.get(`${ARTIFACT_ID_V1}:${ARTIFACT_HASH_V1}`);
  assert.ok(row, "artifact row must be created");
  assert.equal(row.status, "incomplete");
  assert.equal(row.chunk_count, 2);
});

test("ensureArtifactIncomplete: is idempotent (no error on duplicate)", async () => {
  const db = makeFakeD1();
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, "incomplete", 50, 2);
  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 2, 50, "0x11"));

  await ensureArtifactIncomplete(db, ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 50, 2);

  assert.equal(db.artifacts.size.get(), 1);
});

test("bcos_gcArtifacts RPC endpoint", async () => {
  const db = makeFakeD1();
  db.config = { id: 1, chain_id: "97", contract_address: CONTRACT, start_block: 10 };
  db.checkpoints.set(100, { block_number: 100, block_hash: "0x" + "1".repeat(64) });

  db.events.set("tx1:0", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 0, 2, 80, "0x11"));
  db.events.set("tx1:1", makeArtifactEvent(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, 1, 2, 81, "0x11"));
  db.artifacts.set(ARTIFACT_ID_V1, ARTIFACT_HASH_V1, "incomplete", 80, 2);

  const env = createEnv(db);
  const response = await handleRequest(
    new Request("https://bcos.test/", {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1,
        method:  "bcos_gcArtifacts",
        params:  {},
      }),
    }),
    env,
  );

  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.result.markedActive, 1);
  assert.equal(result.result.markedSuperseded, 0);
  assert.equal(result.result.deletedIncomplete, 0);
});

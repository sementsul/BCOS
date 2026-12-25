import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { keccak256Hex } from "bcos-rpc-node";
import { handleRequest } from "../dist/index.js";
import { decodeInboxEvent, syncInboxEvents } from "../dist/indexer.js";
import { deriveAndCheckpointState, deriveInboxState, loadLatestStateCheckpoint } from "../dist/state-executor.js";

const CONTRACT = "0x2222222222222222222222222222222222222222";
const ARTIFACT_ID = `0x${"a".repeat(64)}`;
const ARTIFACT_HASH = `0x${"b".repeat(64)}`;
const TOPICS = {
  artifact: eventTopic("ArtifactChunk(bytes32,bytes32,uint32,uint32,bytes)"),
  transaction: eventTopic("DosTransaction(bytes32,address,bytes)"),
  snapshot: eventTopic("StateSnapshotAnchored(bytes32,uint64,bytes32,uint32,uint32,string)"),
};

function eventTopic(signature) {
  return keccak256Hex(new TextEncoder().encode(signature));
}

function word(value) {
  return BigInt(value).toString(16).padStart(64, "0");
}

function encodeDynamicBytes(bytes) {
  const content = bytes.slice(2);
  const length = content.length / 2;
  const padded = content.padEnd(Math.ceil(content.length / 64) * 64, "0");
  return `${word(length)}${padded}`;
}

function encodeArtifactData(chunkIndex, chunkCount, bytes) {
  return `0x${word(chunkIndex)}${word(chunkCount)}${word(96)}${encodeDynamicBytes(bytes)}`;
}

function encodeTransactionData(bytes) {
  return `0x${word(32)}${encodeDynamicBytes(bytes)}`;
}

function encodeSnapshotData() {
  const uri = `0x${Buffer.from("ipfs://snapshot").toString("hex")}`;
  const checkpointHash = `0x${"c".repeat(64)}`;
  return `0x${word(123)}${checkpointHash.slice(2)}${word(1)}${word(2)}${word(160)}${encodeDynamicBytes(uri)}`;
}

function makeLog({ block, blockHash, tx = 1, index = 0, topics, data }) {
  return {
    address: CONTRACT,
    blockNumber: `0x${block.toString(16)}`,
    blockHash,
    transactionHash: `0x${tx.toString(16).padStart(64, "0")}`,
    logIndex: `0x${index.toString(16)}`,
    topics,
    data,
  };
}

class FakeD1 {
  config = null;
  checkpoints = new Map();
  events = new Map();
  accounts = new Map();
  storage = new Map();
  replayGenesisAccounts = new Map();
  replayGenesisStorage = new Map();
  derivedMeta = null;
  derivedTransactions = new Map();
  derivedReceipts = new Map();
  derivedBlocks = new Map();
  artifacts = new Map();
  snapshotCheckpoints = new Map();

  prepare(query) {
    const statement = {
      query,
      values: [],
      bind: (...values) => {
        statement.values = values;
        return statement;
      },
      first: async () => this.first(statement),
      all: async () => this.all(statement),
      run: async () => this.run(statement),
    };
    return statement;
  }

  async batch(statements) {
    const previous = {
      config: this.config,
      checkpoints: new Map(this.checkpoints),
      events: new Map(this.events),
      snapshotCheckpoints: new Map(this.snapshotCheckpoints),
    };
    try {
      for (const statement of statements) await this.run(statement);
      return [];
    } catch (error) {
      this.config = previous.config;
      this.checkpoints = previous.checkpoints;
      this.events = previous.events;
      this.snapshotCheckpoints = previous.snapshotCheckpoints;
      throw error;
    }
  }

  async first(statement) {
    if (statement.query.includes("FROM indexer_config")) return this.config;
    if (statement.query.includes("FROM indexer_checkpoints")) {
      return this.sortedCheckpoints()[0] ?? null;
    }
    if (statement.query.includes("FROM derived_state_meta")) {
      return this.derivedMeta;
    }
    if (statement.query.includes("FROM derived_receipts")) {
      return this.derivedReceipts.get(statement.values[0]) ?? null;
    }
    if (statement.query.includes("FROM derived_transactions")) {
      return this.derivedTransactions.get(statement.values[0]) ?? null;
    }
    if (statement.query.includes("FROM derived_blocks")) {
      return this.derivedBlocks.get(statement.values[0]) ?? null;
    }
    if (statement.query.includes("FROM accounts WHERE address")) {
      return this.accounts.get(statement.values[0]) ?? null;
    }
    if (statement.query.includes("FROM snapshot_checkpoints")) {
      const latest = [...this.snapshotCheckpoints.values()].sort(
        (left, right) => right.block_number - left.block_number,
      )[0];
      return latest ?? null;
    }
    if (statement.query.includes("FROM inbox_events") && statement.query.includes("event_type = 'snapshot'")) {
      const snapshots = [...this.events.values()]
        .filter((event) => event.event_type === "snapshot")
        .sort((left, right) =>
          right.block_number - left.block_number || right.log_index - left.log_index,
        );
      return snapshots[0] ?? null;
    }
    throw new Error(`Unexpected first query: ${statement.query}`);
  }

  async all(statement) {
    if (statement.query.includes("FROM replay_genesis_accounts")) {
      return { results: [...this.replayGenesisAccounts.values()] };
    }
    if (statement.query.includes("FROM replay_genesis_storage")) {
      return { results: [...this.replayGenesisStorage.values()] };
    }
    if (statement.query.includes("FROM accounts")) {
      return { results: [...this.accounts.values()] };
    }
    if (statement.query.includes("FROM contract_storage")) {
      return { results: [...this.storage.values()] };
    }
    if (statement.query.includes("FROM indexer_checkpoints")) {
      const before = statement.values[0];
      const limit = statement.values[1];
      return {
        results: this.sortedCheckpoints()
          .filter((checkpoint) => checkpoint.block_number < before)
          .slice(0, limit),
      };
    }
    if (statement.query.includes("FROM inbox_events")) {
      let events = [...this.events.values()];
      if (statement.query.includes("event_type = 'artifact_chunk'")) {
        const artifactId = statement.values[0];
        return {
          results: events
            .filter((event) => event.event_type === "artifact_chunk" && event.event_key === artifactId)
            .sort((left, right) => left.block_number - right.block_number || left.log_index - right.log_index),
        };
      }
      if (statement.query.includes("WHERE event_type = 'transaction'")) {
        return {
          results: events
            .filter((event) => event.event_type === "transaction")
            .sort((left, right) =>
              left.block_number - right.block_number ||
              left.log_index - right.log_index ||
              left.transaction_hash.localeCompare(right.transaction_hash),
            ),
        };
      }
      let limit;
      if (statement.query.includes("transaction_hash > ?")) {
        const [blockNumber, , logIndex, , transactionHash] = statement.values;
        events = events.filter((event) =>
          event.block_number > blockNumber ||
          (event.block_number === blockNumber &&
            (event.log_index > logIndex ||
              (event.log_index === logIndex && event.transaction_hash > transactionHash))),
        );
        limit = statement.values[statement.values.length - 1];
      } else {
        const fromBlock = statement.values[0];
        events = events.filter((event) => event.block_number >= fromBlock);
        limit = statement.values[statement.values.length - 1];
      }
      return {
        results: events
          .sort((left, right) =>
            left.block_number - right.block_number ||
            left.log_index - right.log_index ||
            left.transaction_hash.localeCompare(right.transaction_hash),
          )
          .slice(0, limit),
      };
    }
    // findAndActivateCompleteArtifacts CTA: get artifacts with matching chunk count for complete detection
    // (these all() calls come from background runArtifactGc during sync — return empty so sync tests still work)
    if (statement.query.includes("MAX(block_number)") && statement.query.includes("GROUP BY artifact_id, artifact_hash")) {
      return { results: [] };
    }
    // applySupersession subquery: artifact_ids with multiple active versions
    if (statement.query.includes("FROM artifacts") && statement.query.includes("GROUP BY artifact_id") &&
        statement.query.includes("HAVING COUNT(*) > 1")) {
      return { results: [] };
    }
    // applySupersession: per-artifact_keyed lookup of newest block per (artifact_id, artifact_hash)
    if (statement.query.includes("MAX(block_number)") && statement.query.includes("GROUP BY artifact_id, artifact_hash")) {
      return { results: [] };
    }
    // gcSupersededArtifacts: active artifacts within block window (subquery for filtering superseded delete)
    if (statement.query.includes("status = 'active'") && statement.query.includes("block_number <") &&
        statement.query.includes("GROUP BY artifact_id") && !statement.query.includes("HAVING")) {
      return { results: [] };
    }
    // gcSupersededArtifacts: superseded rows older than cutoff with newer active version
    if (statement.query.includes("status = 'superseded'") && statement.query.includes("block_number <")) {
      return { results: [] };
    }
    // gcSupersededArtifacts: single-active artifact_ids for union
    if (statement.query.includes("status = 'active'") && statement.query.includes("HAVING COUNT(*) = 1")) {
      return { results: [] };
    }
    // gcIncompleteArtifacts: SELECT artifact_id FROM artifacts WHERE block_number <= ?
    if (statement.query.includes("FROM artifacts") && statement.query.includes("block_number <= ?") && !statement.query.includes("GROUP BY")) {
      return { results: [] };
    }
    // gcReorgedArtifacts: SELECT artifact_id FROM artifacts WHERE block_number > ?
    if (statement.query.includes("FROM artifacts") && statement.query.includes("block_number > ?") && !statement.query.includes("GROUP BY")) {
      return { results: [] };
    }
    // gcReorgedArtifacts: DELETE FROM artifacts WHERE block_number > ?
    if (statement.query.startsWith("DELETE FROM artifacts") && statement.query.includes("block_number > ?")) {
      return {};
    }
  }

  async run(statement) {
    const { query, values } = statement;
    if (query.startsWith("DELETE FROM accounts")) {
      this.accounts.clear();
      return {};
    }
    if (query.startsWith("DELETE FROM contract_storage")) {
      this.storage.clear();
      return {};
    }
    if (query.startsWith("INSERT INTO accounts")) {
      const [address, balance, nonce, code] = values;
      this.accounts.set(address, { address, balance, nonce, code });
      return {};
    }
    if (query.startsWith("INSERT INTO contract_storage")) {
      const [address, slot, value] = values;
      this.storage.set(`${address}:${slot}`, { address, slot, value });
      return {};
    }
    if (query.startsWith("DELETE FROM derived_transactions")) {
      this.derivedTransactions.clear();
      return {};
    }
    if (query.startsWith("DELETE FROM derived_receipts")) {
      this.derivedReceipts.clear();
      return {};
    }
    if (query.startsWith("DELETE FROM derived_blocks")) {
      this.derivedBlocks.clear();
      return {};
    }
    if (query.startsWith("INSERT INTO derived_transactions")) {
      const [hash, blockNumber, transactionIndex, sender, recipient, nonce, gasLimit, gasUsed, effective, value, input, status, receipt] = values;
      this.derivedTransactions.set(hash, {
        hash, block_number: blockNumber, transaction_index: transactionIndex,
        sender, recipient, nonce, gas_limit: gasLimit, gas_used: gasUsed,
        effective_gas_price: effective, value, input, status, receipt_json: receipt,
      });
      return {};
    }
    if (query.startsWith("INSERT INTO derived_receipts")) {
      const [hash, blockNumber, blockHash, status, receipt] = values;
      this.derivedReceipts.set(hash, { receipt_json: receipt, transaction_hash: hash, block_number: blockNumber, block_hash: blockHash, status });
      return {};
    }
    if (query.startsWith("INSERT INTO derived_blocks")) {
      const [blockNumber, blockHash, parentHash, block] = values;
      this.derivedBlocks.set(blockNumber, { block_json: block, block_number: blockNumber, block_hash: blockHash, parent_hash: parentHash });
      return {};
    }
    if (query.includes("INSERT INTO derived_state_meta")) {
      const [id, stateSchema, vmVersion, logicalBlockNumber, checkpointBlock, checkpointHash] = values;
      this.derivedMeta = {
        id, state_schema: stateSchema, vm_version: vmVersion,
        logical_block_number: logicalBlockNumber,
        checkpoint_block_number: checkpointBlock,
        checkpoint_block_hash: checkpointHash,
      };
      return {};
    }
    if (query.startsWith("INSERT INTO indexer_config")) {
      this.config ??= {
        id: 1,
        chain_id: values[0],
        contract_address: values[1],
        start_block: values[2],
      };
      return {};
    }
    if (query.startsWith("INSERT INTO indexer_checkpoints")) {
      this.checkpoints.set(values[0], { block_number: values[0], block_hash: values[1] });
      return {};
    }
    if (query.startsWith("INSERT OR REPLACE INTO snapshot_checkpoints")) {
      const [block_number, block_hash, transaction_hash, state_root] = values;
      this.snapshotCheckpoints.set(block_number, { block_number, block_hash, transaction_hash, state_root });
      return {};
    }
    if (query.startsWith("DELETE FROM snapshot_checkpoints")) {
      this.snapshotCheckpoints.clear();
      return {};
    }
    if (query.startsWith("DELETE FROM derived_state_meta")) {
      this.derivedMeta = null;
      return {};
    }
    if (query.startsWith("INSERT INTO inbox_events")) {
      const [transaction_hash, log_index, block_number, block_hash, event_type, event_key, event_data] = values;
      this.events.set(`${transaction_hash}:${log_index}`, {
        transaction_hash,
        log_index,
        block_number,
        block_hash,
        event_type,
        event_key,
        event_data,
      });
      return {};
    }
    if (query.startsWith("DELETE FROM inbox_events")) {
      for (const [id, event] of this.events) {
        if (event.block_number > values[0]) this.events.delete(id);
      }
      return {};
    }
    if (query.startsWith("DELETE FROM indexer_checkpoints")) {
      for (const [block, checkpoint] of this.checkpoints) {
        if (checkpoint.block_number > values[0]) this.checkpoints.delete(block);
      }
      return {};
    }
    // deleteArtifact: delete artifact_chunk from inbox_events, then artifact row
    if (query.startsWith("DELETE FROM inbox_events") && query.includes("artifact_chunk")) {
      const artifactId = values[0];
      for (const [id, event] of this.events) {
        if (event.event_type === "artifact_chunk" && event.event_key === artifactId) this.events.delete(id);
      }
      return {};
    }
    if (query.startsWith("DELETE FROM artifacts")) {
      // deleteArtifact: DELETE FROM artifacts WHERE artifact_id = ? (new gcReorgedArtifacts)
      if (query.includes("artifact_id = ?")) {
        const artifactId = values[0];
        for (const [key, row] of this.artifacts) {
          if (row.artifact_id === artifactId) this.artifacts.delete(key);
        }
        return { changes: 0 };
      }
      // gcReorgedArtifacts: block_number <= reorgBlock filter (legacy path — kept for compatibility)
      const maxBlock = values[0];
      let deleted = 0;
      for (const [key, row] of this.artifacts) {
        if (row.block_number <= maxBlock) { this.artifacts.delete(key); deleted++; }
      }
      return { changes: deleted };
    }
    // ensureArtifactIncomplete: upsert (ON CONFLICT updates incomplete row)
    if (query.includes("INTO artifacts")) {
      // Handle INSERT OR IGNORE (ensureArtifactIncomplete uses OR IGNORE, no ON CONFLICT)
      if (query.includes("OR IGNORE") || query.includes("ON CONFLICT")) {
        const [artifact_id, artifact_hash, status, block_number, chunk_count, byte_length] = values;
        const key = `${artifact_id}:${artifact_hash}`;
        this.artifacts.set(key, { artifact_id, artifact_hash, status, block_number, chunk_count, byte_length });
        return {};
      }
      const [artifact_id, artifact_hash, status, block_number, chunk_count] = values;
      const key = `${artifact_id}:${artifact_hash}`;
      this.artifacts.set(key, { artifact_id, artifact_hash, status: status ?? "incomplete", block_number, chunk_count });
      return {};
    }
    // applySupersession: UPDATE status = 'superseded' WHERE artifact_id, active, hash !=, block < maxBlock
    if (query.startsWith("UPDATE artifacts")) {
      const [newStatus, artifact_id, hash, maxBlock] = values;
      let changes = 0;
      for (const row of this.artifacts.values()) {
        if (row.artifact_id === artifact_id && row.status === "active" &&
            row.artifact_hash !== hash && row.block_number < maxBlock) {
          row.status = newStatus; changes++;
        }
      }
      return { changes };
    }
    throw new Error(`Unexpected write query: ${query}`);
  }

  sortedCheckpoints() {
    return [...this.checkpoints.values()].sort((left, right) => right.block_number - left.block_number);
  }
}

function createRpc(blockHashes, logsByRange = () => []) {
  return async (_url, init) => {
    const body = JSON.parse(init.body);
    const requests = Array.isArray(body) ? body : [body];
    const responses = requests.map((request) => {
      const [params] = request.params;
      let result;
      if (request.method === "eth_chainId") {
        result = "0x61";
      } else if (request.method === "eth_blockNumber") {
        result = "0x32";
      } else if (request.method === "eth_getBlockByNumber") {
        const block = Number.parseInt(params.slice(2), 16);
        result = { number: params, hash: blockHashes.get(block) ?? blockHash(block) };
      } else if (request.method === "eth_getLogs") {
        const from = Number.parseInt(params.fromBlock.slice(2), 16);
        const to = Number.parseInt(params.toBlock.slice(2), 16);
        result = logsByRange(from, to);
      } else {
        throw new Error(`Unexpected RPC method: ${request.method}`);
      }
      return { jsonrpc: "2.0", id: request.id, result };
    });
    return new Response(JSON.stringify(Array.isArray(body) ? responses : responses[0]));
  };
}

function blockHash(block) {
  return `0x${block.toString(16).padStart(64, "0")}`;
}

function createEnv(db) {
  return {
    DB: db,
    BSC_RPC_URL: "https://bsc-rpc.example/",
    BSC_CHAIN_ID: "97",
    DOS_INBOX_ADDRESS: CONTRACT,
    BSC_START_BLOCK: "10",
    BSC_CONFIRMATIONS: "5",
    BSC_MAX_BLOCKS_PER_SYNC: "20",
  };
}

test("decodes all DosInbox event formats and verifies transaction envelopes", () => {
  const artifact = decodeInboxEvent(
    [TOPICS.artifact, ARTIFACT_ID, ARTIFACT_HASH],
    encodeArtifactData(1, 2, "0xdeadbeef"),
  );
  assert.deepEqual(artifact, {
    type: "artifact_chunk",
    key: ARTIFACT_ID,
    data: { artifactHash: ARTIFACT_HASH, chunkIndex: 1, chunkCount: 2, data: "0xdeadbeef" },
  });

  const envelope = "0x1234abcd";
  const logicalHash = keccak256Hex(Uint8Array.from([0x12, 0x34, 0xab, 0xcd]));
  const sender = `0x${"0".repeat(24)}${"d".repeat(40)}`;
  const transaction = decodeInboxEvent(
    [TOPICS.transaction, logicalHash, sender],
    encodeTransactionData(envelope),
  );
  assert.deepEqual(transaction, {
    type: "transaction",
    key: logicalHash,
    data: { sender: `0x${"d".repeat(40)}`, envelope },
  });

  const snapshot = decodeInboxEvent(
    [TOPICS.snapshot, `0x${"e".repeat(64)}`],
    encodeSnapshotData(),
  );
  assert.equal(snapshot.type, "snapshot");
  assert.equal(snapshot.data.checkpointBlock, 123);
  assert.equal(snapshot.data.contentUri, "ipfs://snapshot");

  assert.throws(
    () => decodeInboxEvent(
      [TOPICS.transaction, `0x${"f".repeat(64)}`, sender],
      encodeTransactionData(envelope),
    ),
    /does not match its logical hash/,
  );
});

test("indexes confirmed logs and rewinds D1 to a canonical checkpoint after a reorg", async () => {
  const db = new FakeD1();
  const hashes = new Map(Array.from({ length: 60 }, (_, block) => [block, blockHash(block)]));
  const artifactLog = makeLog({
    block: 12,
    blockHash: hashes.get(12),
    topics: [TOPICS.artifact, ARTIFACT_ID, ARTIFACT_HASH],
    data: encodeArtifactData(0, 1, "0xdeadbeef"),
  });
  const oldTransactionEnvelope = "0x1234";
  const oldTransactionHash = keccak256Hex(Uint8Array.from([0x12, 0x34]));
  const senderTopic = `0x${"0".repeat(24)}${"d".repeat(40)}`;
  const oldTransactionLog = makeLog({
    block: 32,
    tx: 2,
    blockHash: hashes.get(32),
    topics: [TOPICS.transaction, oldTransactionHash, senderTopic],
    data: encodeTransactionData(oldTransactionEnvelope),
  });
  let newChain = false;
  const fetcher = createRpc(hashes, (from, to) => {
    if (from <= 12 && to >= 12) return [artifactLog];
    if (from <= 32 && to >= 32) return [newChain ? makeLog({
      block: 40,
      tx: 3,
      blockHash: hashes.get(40),
      topics: [TOPICS.transaction, oldTransactionHash, senderTopic],
      data: encodeTransactionData(oldTransactionEnvelope),
    }) : oldTransactionLog];
    return [];
  });
  const env = createEnv(db);

  const first = await syncInboxEvents(env, fetcher);
  assert.deepEqual(first, {
    indexedFromBlock: 10,
    indexedToBlock: 45,
    logsIndexed: 2,
    rewoundToBlock: null,
    limitReached: false,
  });
  assert.deepEqual(db.sortedCheckpoints().map((checkpoint) => checkpoint.block_number), [45, 29]);
  assert.equal(db.events.size, 2);

  newChain = true;
  for (let block = 30; block <= 45; block += 1) {
    hashes.set(block, `0x${"9".repeat(62)}${block.toString(16).padStart(2, "0")}`);
  }
  const second = await syncInboxEvents(env, fetcher);
  assert.deepEqual(second, {
    indexedFromBlock: 30,
    indexedToBlock: 45,
    logsIndexed: 1,
    rewoundToBlock: 29,
    limitReached: false,
  });
  assert.deepEqual(db.sortedCheckpoints().map((checkpoint) => checkpoint.block_number), [45, 29]);
  assert.equal(db.events.size, 2);
  assert.ok([...db.events.values()].some((event) => event.block_number === 40));
  assert.ok(![...db.events.values()].some((event) => event.block_number === 32));

  const response = await handleRequest(new Request("https://bcos.test/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "bcos_getInboxEvents",
      params: { fromBlock: "0x0", limit: 1 },
    }),
  }), env);
  const pageOne = await response.json();
  assert.equal(pageOne.result.events.length, 1);
  assert.equal(typeof pageOne.result.nextCursor, "string");

  const nextResponse = await handleRequest(new Request("https://bcos.test/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "bcos_getInboxEvents",
      params: { cursor: pageOne.result.nextCursor, limit: 1 },
    }),
  }), env);
  const pageTwo = await nextResponse.json();
  assert.equal(pageTwo.result.events.length, 1);
  assert.equal(pageTwo.result.nextCursor, null);
});

test("rejects unconfigured and mismatched BSC networks instead of indexing data", async () => {
  const db = new FakeD1();
  await assert.rejects(() => syncInboxEvents({ DB: db }), /BSC_RPC_URL is not configured/);

  const env = createEnv(db);
  const wrongChain = async (_url, init) => {
    const body = JSON.parse(init.body);
    const requests = Array.isArray(body) ? body : [body];
    const responses = requests.map((request) => ({
      jsonrpc: "2.0",
      id: request.id,
      result: "0x38",
    }));
    return new Response(JSON.stringify(Array.isArray(body) ? responses : responses[0]));
  };
  await assert.rejects(() => syncInboxEvents(env, wrongChain), /chain ID mismatch/);
  assert.equal(db.checkpoints.size, 0);
});

test("stops at the last block that was read when the endpoint refuses the request", async () => {
  const db = new FakeD1();
  const hashes = new Map(Array.from({ length: 60 }, (_, block) => [block, blockHash(block)]));
  const working = createRpc(hashes);
  let batches = 0;
  const limited = async (url, init) => {
    const body = JSON.parse(init.body);
    if (!Array.isArray(body)) return working(url, init);
    batches += 1;
    // The first range is read, the second one is refused.
    if (batches > 1) return new Response("Too many requests", { status: 429 });
    return working(url, init);
  };

  const result = await syncInboxEvents(createEnv(db), limited);
  assert.equal(result.limitReached, true);
  assert.equal(result.indexedToBlock, 29);
  // The checkpoint keeps the place, so the next run continues from there.
  assert.equal(db.checkpoints.get(29)?.block_number, 29);
});

test("ends the run with a limit instead of an error when the endpoint refuses at once", async () => {
  const db = new FakeD1();
  const limited = async () => new Response("Too many requests", { status: 429 });
  const result = await syncInboxEvents(createEnv(db), limited);
  assert.equal(result.limitReached, true);
  assert.equal(result.indexedToBlock, null);
  assert.equal(db.checkpoints.size, 0);
});

test("rotates to a fallback BSC RPC when the primary endpoint fails", async () => {
  const db = new FakeD1();
  const hashes = new Map(Array.from({ length: 60 }, (_, block) => [block, blockHash(block)]));
  const working = createRpc(hashes);
  const attemptedUrls = [];
  const env = {
    ...createEnv(db),
    BSC_RPC_FALLBACK_URLS: "https://bsc-fallback.example/",
  };
  const fetcher = async (url, init) => {
    attemptedUrls.push(url);
    if (url.startsWith("https://bsc-fallback.example/")) return working(url, init);
    return new Response("upstream unavailable", { status: 503 });
  };

  const result = await syncInboxEvents(env, fetcher);
  assert.equal(result.indexedToBlock, 45);
  assert.ok(attemptedUrls.some((url) => url.startsWith("https://bsc-fallback.example/")));
});

test("caches read-only account lookups in the isolate", async () => {
  const db = new FakeD1();
  db.accounts.set("0x1111111111111111111111111111111111111111", {
    address: "0x1111111111111111111111111111111111111111",
    balance: "42",
    nonce: "0",
    code: "0x",
  });
  const env = { ...createEnv(db), BCOS_LOGICAL_CHAIN_ID: "32902" };
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "eth_getBalance",
    params: ["0x1111111111111111111111111111111111111111", "latest"],
  });
  const first = await handleRequest(new Request("https://bcos.test/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  }), env);
  assert.deepEqual(await first.json(), {
    jsonrpc: "2.0",
    id: 1,
    result: "0x2a",
  });

  db.accounts.clear();
  const second = await handleRequest(new Request("https://bcos.test/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  }), env);
  assert.deepEqual(await second.json(), {
    jsonrpc: "2.0",
    id: 1,
    result: "0x2a",
  });
});

test("rejects logs whose block hash is not canonical", async () => {
  const db = new FakeD1();
  const hashes = new Map(Array.from({ length: 60 }, (_, block) => [block, blockHash(block)]));
  const nonCanonicalLog = makeLog({
    block: 12,
    blockHash: `0x${"f".repeat(64)}`,
    topics: [TOPICS.artifact, ARTIFACT_ID, ARTIFACT_HASH],
    data: encodeArtifactData(0, 1, "0xdeadbeef"),
  });
  const fetcher = createRpc(hashes, (from, to) => from <= 12 && to >= 12 ? [nonCanonicalLog] : []);

  await assert.rejects(() => syncInboxEvents(createEnv(db), fetcher), /non-canonical block 12/);
  assert.equal(db.events.size, 0);
  assert.equal(db.checkpoints.size, 0);
});

test("accepts a carrier envelope produced by a wallet signature for chain 32902", async () => {
  // Produced by `chain/scripts/e2e-carrier.cjs`: a wallet signs the logical
  // transaction, the relayer publishes it through DosInbox.submitTransaction.
  const envelope = "0x02f86d82808680843b9aca008477359400830186a09433333333333333333333333333333333333333338080c080a09508f3a0e4b3ee25e7d7ee3c1200f84bb968350f4c0359209f0c1644d395ff32a02aad8046ebc58959f7a94cd987c649f93ca746e87086462379afbda868395331";
  const logicalHash = keccak256Hex(Uint8Array.from(Buffer.from(envelope.slice(2), "hex")));
  const sender = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
  const senderTopic = `0x${"0".repeat(24)}${sender.slice(2)}`;

  const event = decodeInboxEvent(
    [TOPICS.transaction, logicalHash, senderTopic],
    encodeTransactionData(envelope),
  );
  assert.equal(event.type, "transaction");
  assert.equal(event.key, logicalHash);
  assert.equal(event.data.envelope, envelope);
  assert.equal(event.data.sender, sender);

  const db = new FakeD1();
  db.checkpoints.set(12, { block_number: 12, block_hash: blockHash(12) });
  db.replayGenesisAccounts.set(sender, {
    address: sender,
    balance: "1000000000000000000",
    nonce: "0",
    code: "0x",
  });
  db.events.set(`${logicalHash}:0`, {
    transaction_hash: `0x${"a".repeat(64)}`,
    log_index: 0,
    block_number: 12,
    block_hash: blockHash(12),
    event_type: "transaction",
    event_key: logicalHash,
    event_data: JSON.stringify({ sender, envelope }),
  });

  const result = await deriveInboxState(db, "32902");
  assert.equal(result.transactions, 1);
  assert.equal(result.receipts, 1);
  assert.equal(result.logicalBlocks, 1);
});

test("leaves out the envelopes of an account outside the logical chain", async () => {
  // A signed envelope proves who signed it, not that the signer belongs to
  // the chain. The worker only follows the accounts of the chain.
  const envelope = "0x02f86d82808680843b9aca008477359400830186a09433333333333333333333333333333333333333338080c080a09508f3a0e4b3ee25e7d7ee3c1200f84bb968350f4c0359209f0c1644d395ff32a02aad8046ebc58959f7a94cd987c649f93ca746e87086462379afbda868395331";
  const logicalHash = keccak256Hex(Uint8Array.from(Buffer.from(envelope.slice(2), "hex")));
  const sender = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
  const senderTopic = `0x${"0".repeat(24)}${sender.slice(2)}`;

  const event = decodeInboxEvent(
    [TOPICS.transaction, logicalHash, senderTopic],
    encodeTransactionData(envelope),
  );
  assert.equal(event.type, "transaction");
  const db = new FakeD1();
  db.checkpoints.set(12, { block_number: 12, block_hash: blockHash(12) });
  db.replayGenesisAccounts.set(sender, {
    address: sender,
    balance: "1000000000000000000",
    nonce: "0",
    code: "0x",
  });
  db.events.set(`${logicalHash}:0`, {
    transaction_hash: `0x${"a".repeat(64)}`,
    log_index: 0,
    block_number: 12,
    block_hash: blockHash(12),
    event_type: "transaction",
    event_key: logicalHash,
    event_data: JSON.stringify({ sender, envelope }),
  });

  const followed = await deriveInboxState(db, "32902", sender);
  assert.equal(followed.transactions, 1);
  assert.equal(followed.logicalBlocks, 1);

  const foreign = await deriveInboxState(db, "32902", "0x1111111111111111111111111111111111111111");
  // The envelope is still in the inbox, but it is not part of the chain, so
  // nothing is derived from it.
  assert.equal(foreign.receipts, 0);
  assert.equal(foreign.logicalBlocks, 0);
});

test("derives native BNB state and receipt data from an indexed signed envelope", async () => {
  const db = new FakeD1();
  db.checkpoints.set(50, { block_number: 50, block_hash: blockHash(50) });
  db.replayGenesisAccounts.set("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf", {
    address: "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf",
    balance: "1000000000000000000",
    nonce: "0",
    code: "0x",
  });
  const envelope = "0xf8648084773594008252089411111111111111111111111111111111111111117b8081e6a0f31aa0defcbf9b0cc7cfc94c3e2004851563d3dee43ba99e76bc6716f1506ffda00e5d7fffb651da695d383767d8656de08765525175ce0a839e948904b749e39c";
  const hash = "0x19da34960e8508584f73727465b674d95c025fe0214df3e19623e0265431aee2";
  db.events.set(`${hash}:0`, {
    transaction_hash: hash,
    log_index: 0,
    block_number: 50,
    block_hash: blockHash(50),
    event_type: "transaction",
    event_key: hash,
    event_data: JSON.stringify({
      sender: "0x2222222222222222222222222222222222222222",
      envelope,
    }),
  });

  const result = await deriveInboxState(db, "97");
  assert.deepEqual(
    {
      logicalBlocks: result.logicalBlocks,
      transactions: result.transactions,
      receipts: result.receipts,
      checkpointBlock: result.checkpointBlock,
    },
    { logicalBlocks: 1, transactions: 1, receipts: 1, checkpointBlock: 50 },
  );
  assert.equal(db.derivedTransactions.size, 1);
  assert.equal(db.derivedReceipts.size, 1);
  assert.equal(db.derivedBlocks.size, 2);
  assert.equal(db.accounts.get("0x1111111111111111111111111111111111111111").balance, "123");
  assert.equal(db.accounts.get("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf").nonce, "1");

  const restarted = await deriveInboxState(db, "97");
  assert.deepEqual(
    {
      logicalBlocks: restarted.logicalBlocks,
      transactions: restarted.transactions,
      receipts: restarted.receipts,
    },
    { logicalBlocks: 1, transactions: 1, receipts: 1 },
  );
  assert.equal(db.accounts.get("0x1111111111111111111111111111111111111111").balance, "123");
  assert.equal(db.accounts.get("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf").nonce, "1");
});

test("replay includes a signed logical transaction only once across duplicate BSC carriers", async () => {
  const db = new FakeD1();
  db.checkpoints.set(51, { block_number: 51, block_hash: blockHash(51) });
  db.replayGenesisAccounts.set("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf", {
    address: "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf",
    balance: "1000000000000000000",
    nonce: "0",
    code: "0x",
  });
  const envelope = "0xf8648084773594008252089411111111111111111111111111111111111111117b8081e6a0f31aa0defcbf9b0cc7cfc94c3e2004851563d3dee43ba99e76bc6716f1506ffda00e5d7fffb651da695d383767d8656de08765525175ce0a839e948904b749e39c";
  const hash = "0x19da34960e8508584f73727465b674d95c025fe0214df3e19623e0265431aee2";
  for (const [blockNumber, carrierSuffix] of [[50, "a"], [51, "b"]]) {
    const carrierHash = `0x${carrierSuffix.repeat(64)}`;
    db.events.set(`${carrierHash}:0`, {
      transaction_hash: carrierHash,
      log_index: 0,
      block_number: blockNumber,
      block_hash: blockHash(blockNumber),
      event_type: "transaction",
      event_key: hash,
      event_data: JSON.stringify({
        sender: "0x2222222222222222222222222222222222222222",
        envelope,
      }),
    });
  }

  const result = await deriveInboxState(db, "97");
  assert.equal(result.logicalBlocks, 1);
  assert.equal(result.receipts, 1);
  assert.equal(db.derivedTransactions.size, 1);
  assert.equal(db.derivedReceipts.size, 1);
  assert.equal(db.derivedBlocks.size, 2);
  assert.equal(db.accounts.get("0x1111111111111111111111111111111111111111").balance, "123");
  assert.equal(db.accounts.get("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf").nonce, "1");
});

test("reassembles and executes only verified BSC artifact chunks", async () => {
  const db = new FakeD1();
  const artifactId = ARTIFACT_ID;
  const payload = "0xb83412f4";
  const artifactHash = keccak256Hex(Uint8Array.from([0xb8, 0x34, 0x12, 0xf4]));

  db.events.set(`${artifactId}:0`, {
    transaction_hash: `0x${"1".repeat(64)}`,
    log_index: 0,
    block_number: 50,
    block_hash: blockHash(50),
    event_type: "artifact_chunk",
    event_key: artifactId,
    event_data: JSON.stringify({
      artifactHash,
      chunkIndex: 0,
      chunkCount: 1,
      data: payload,
    }),
  });

  const env = createEnv(db);
  const verifiedResponse = await handleRequest(new Request("https://bcos.test/", {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "bcos_getVerifiedArtifact",
      params: { artifactId },
    }),
  }), env);
  const verified = await verifiedResponse.json();
  assert.equal(verified.result.artifactHash, artifactHash);
  assert.equal(verified.result.byteLength, 4);
  assert.equal(verified.result.data, payload);

  const executeResponse = await handleRequest(new Request("https://bcos.test/", {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "bcos_executeArtifact",
      params: { artifactId, gasLimit: "0x2", instructionLimit: 10 },
    }),
  }), env);
  const executed = await executeResponse.json();
  assert.equal(executed.result.halted, true);
  assert.equal(executed.result.registers.ax, "0x1234");

  db.events.clear();
  db.events.set(`${artifactId}:0`, {
    transaction_hash: `0x${"2".repeat(64)}`,
    log_index: 0,
    block_number: 51,
    block_hash: blockHash(51),
    event_type: "artifact_chunk",
    event_key: artifactId,
    event_data: JSON.stringify({
      artifactHash,
      chunkIndex: 0,
      chunkCount: 2,
      data: payload,
    }),
  });
  const incompleteResponse = await handleRequest(new Request("https://bcos.test/", {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "bcos_getVerifiedArtifact",
      params: { artifactId },
    }),
  }), env);
  assert.match((await incompleteResponse.json()).error.message, /incomplete/);
});

function createCheckpointDb() {
  const db = new FakeD1();
  db.checkpoints.set(50, { block_number: 50, block_hash: blockHash(50) });
  db.replayGenesisAccounts.set("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf", {
    address: "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf",
    balance: "1000000000000000000",
    nonce: "0",
    code: "0x",
  });
  const envelope = "0xf8648084773594008252089411111111111111111111111111111111111111117b8081e6a0f31aa0defcbf9b0cc7cfc94c3e2004851563d3dee43ba99e76bc6716f1506ffda00e5d7fffb651da695d383767d8656de08765525175ce0a839e948904b749e39c";
  const txHash = "0x19da34960e8508584f73727465b674d95c025fe0214df3e19623e0265431aee2";
  db.events.set(`${txHash}:0`, {
    transaction_hash: txHash,
    log_index: 0,
    block_number: 50,
    block_hash: blockHash(50),
    event_type: "transaction",
    event_key: txHash,
    event_data: JSON.stringify({
      sender: "0x2222222222222222222222222222222222222222",
      envelope,
    }),
  });
  const snapshotTxHash = `0x${"d".repeat(64)}`;
  const snapshotHash = `0x${"e".repeat(64)}`;
  db.events.set(`${snapshotTxHash}:0`, {
    transaction_hash: snapshotTxHash,
    log_index: 0,
    block_number: 51,
    block_hash: blockHash(51),
    event_type: "snapshot",
    event_key: snapshotHash,
    event_data: JSON.stringify({
      checkpointBlock: 50,
      checkpointBlockHash: blockHash(50),
      stateSchema: 1,
      vmVersion: 1,
      contentUri: "ipfs://snapshot",
    }),
  });
  return { db, txHash, snapshotTxHash, snapshotHash };
}

test("checkpoints the derived state root against an anchored snapshot", async () => {
  const { db, snapshotTxHash } = createCheckpointDb();

  const first = await deriveAndCheckpointState(db, "97");
  assert.equal(first.diverged, false);
  assert.equal(first.rebuilt, false);
  assert.ok(first.stateRoot.startsWith("0x"));

  const checkpoint = await loadLatestStateCheckpoint(db);
  assert.ok(checkpoint);
  assert.equal(checkpoint.block_number, 50);
  assert.equal(checkpoint.block_hash, blockHash(50));
  assert.equal(checkpoint.transaction_hash, snapshotTxHash);
  assert.equal(checkpoint.state_root, first.stateRoot);

  // A second run over unchanged inbox events reproduces the same root, so the
  // stored checkpoint still matches the anchor and nothing is rebuilt.
  const second = await deriveAndCheckpointState(db, "97");
  assert.equal(second.diverged, false);
  assert.equal(second.rebuilt, false);
  assert.equal(second.stateRoot, first.stateRoot);
  const after = await loadLatestStateCheckpoint(db);
  assert.equal(after.state_root, first.stateRoot);
});

test("resets and rebuilds the derived state when the root diverges from the anchor", async () => {
  const { db, snapshotTxHash } = createCheckpointDb();

  const first = await deriveAndCheckpointState(db, "97");
  assert.equal(first.diverged, false);

  // The stored checkpoint no longer matches the freshly derived root: the
  // events behind the anchor changed, so the state is reset and rebuilt.
  db.snapshotCheckpoints.set(50, {
    block_number: 50,
    block_hash: blockHash(50),
    transaction_hash: snapshotTxHash,
    state_root: `0x${"f".repeat(64)}`,
  });
  // A stale account that the reset must clear.
  db.accounts.set("0x9999999999999999999999999999999999999999", {
    address: "0x9999999999999999999999999999999999999999",
    balance: "1",
    nonce: "0",
    code: "0x",
  });

  const second = await deriveAndCheckpointState(db, "97");
  assert.equal(second.diverged, true);
  assert.equal(second.rebuilt, true);
  assert.equal(second.stateRoot, first.stateRoot);
  assert.equal(db.accounts.has("0x9999999999999999999999999999999999999999"), false);
  assert.equal(db.accounts.get("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf").nonce, "1");
  assert.equal(db.accounts.get("0x1111111111111111111111111111111111111111").balance, "123");
  const checkpoint = await loadLatestStateCheckpoint(db);
  assert.equal(checkpoint.state_root, first.stateRoot);
});

test("rebuilds the derived state after the events behind the anchor changed", async () => {
  const { db, txHash } = createCheckpointDb();

  const first = await deriveAndCheckpointState(db, "97");
  assert.equal(first.diverged, false);

  // A reorg removed the transaction behind the anchor; the inbox now derives a
  // different root while the anchor itself is unchanged.
  db.events.delete(`${txHash}:0`);

  const second = await deriveAndCheckpointState(db, "97");
  assert.equal(second.diverged, true);
  assert.equal(second.rebuilt, true);
  assert.notEqual(second.stateRoot, first.stateRoot);
  assert.equal(db.derivedTransactions.size, 0);
  assert.equal(db.accounts.get("0x7e5f4552091a69125d5dfcb7b8c2659029395bdf").nonce, "0");
  const checkpoint = await loadLatestStateCheckpoint(db);
  assert.equal(checkpoint.state_root, second.stateRoot);
});

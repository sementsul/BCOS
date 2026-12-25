import {
  BcosDex,
  createDexRuntime,
  decodeSignedTransaction,
  encodeRlp,
  executeComInTransaction,
  GasMeter,
  keccak256Hex,
  normalizeAddress,
  StateManager,
  TransactionDecodeError,
} from "bcos-rpc-node";
import type { DexRuntime } from "bcos-rpc-node";
import type { D1Database, D1PreparedStatement } from "./indexer.js";

const BASE_FEE = 1_000_000_000n;
const FEE_RECIPIENT = "0x0000000000000000000000000000000000000001";
const STATE_SCHEMA = 1;
const VM_VERSION = 1;

interface IndexedTransactionRow {
  event_key: string;
  event_data: string;
  block_number: number;
  block_hash: string;
  log_index: number;
  transaction_hash: string;
}

interface AccountRow {
  address: string;
  balance: string;
  nonce: string;
  code: string;
}

interface StorageRow {
  address: string;
  slot: string;
  value: string;
}

interface CheckpointRow {
  block_number: number;
  block_hash: string;
}

export interface DerivedStateResult {
  logicalBlocks: number;
  transactions: number;
  receipts: number;
  checkpointBlock: number;
  checkpointHash: string;
  /** Merkle state root of all accounts and contract storage (StateManager.getStateRoot()) */
  stateRoot: string;
}

/** A StateSnapshotAnchored event read from the indexed inbox events. */
export interface AnchoredSnapshot {
  snapshotHash: string;
  checkpointBlock: number;
  checkpointBlockHash: string;
  stateSchema: number;
  vmVersion: number;
  contentUri: string;
  transactionHash: string;
}

/** A checkpoint of the derived state root stored in D1. */
export interface StateCheckpoint {
  block_number: number;
  block_hash: string;
  transaction_hash: string;
  state_root: string;
}

/** The outcome of deriving the state together with its snapshot checkpoint. */
export interface SnapshotCheckpointOutcome extends DerivedStateResult {
  /** The derived state root no longer matched the checkpoint the previous run stored. */
  diverged: boolean;
  /** The derived state was reset and rebuilt after a divergence. */
  rebuilt: boolean;
}

/**
 * The accounting of the exchange, bound to the addresses of the contracts of
 * the chain. Without the addresses the worker has no exchange, and a
 * contract of the pool cannot reach it.
 */
export function createDexRuntimeForState(
  state: StateManager,
  value: string | undefined,
  authorizedMinters?: readonly string[],
): DexRuntime | undefined {
  if (value === undefined) return undefined;
  const parts = value.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
  if (parts.length !== 2) {
    throw new Error("BCOS_DEX_ADDRESSES must hold the address of the token and the address of the pool.");
  }
  return createDexRuntime(
    new BcosDex(state, normalizeAddress(parts[0]!), normalizeAddress(parts[1]!)),
    { authorizedMinters },
  );
}

/**
 * The state of the chain as the derived tables hold it. A read only call
 * runs against it, so a wallet sees the same balances, the same storage and
 * the same reserves that the chain holds.
 */
export async function loadDerivedState(
  db: D1Database,
  dexAddressesValue?: string,
  authorizedMinters?: readonly string[],
): Promise<{ state: StateManager; dex: ReturnType<typeof createDexRuntimeForState> }> {
  const [accountRows, storageRows] = await Promise.all([
    db.prepare("SELECT address, balance, nonce, code FROM accounts")
      .all<AccountRow>()
      .then((result) => result.results),
    db.prepare("SELECT address, slot, value FROM contract_storage")
      .all<StorageRow>()
      .then((result) => result.results),
  ]);

  const state = new StateManager();
  const dex = createDexRuntimeForState(state, dexAddressesValue, authorizedMinters);
  const setup = state.beginTransaction();
  for (const account of accountRows) {
    const address = normalizeAddress(account.address);
    setup.setBalance(address, parseDatabaseUint(account.balance, "balance"));
    setup.setNonce(address, parseDatabaseUint(account.nonce, "nonce"));
    setup.setCode(address, parseHexBytes(account.code, "account code"));
  }
  for (const storage of storageRows) {
    setup.setStorage(
      normalizeAddress(storage.address),
      normalizeHexWord(storage.slot, "storage slot"),
      normalizeHexWord(storage.value, "storage value"),
    );
  }
  setup.commit();
  return { state, dex };
}

/**
 * The accounts that may sign the logical transactions of the chain. A signed
 * envelope proves who signed it, but not that the signer belongs to the
 * chain, so the worker only follows the accounts of the chain.
 *
 * An empty list means that every signer is followed, which is only safe
 * while the chain has no known signers.
 *
 * The single entry `*` opens the chain: every account whose signed envelope
 * reaches the inbox becomes part of it. That is the normal rule of a public
 * network, but the operator pays the BSC carrier gas of the queue and the
 * state of the chain then grows with every sender, so it is an explicit
 * choice rather than the default.
 */
export function parseLogicalSigners(value: string | undefined): Set<string> {
  const signers = new Set<string>();
  if (value === undefined) return signers;
  if (value.trim() === "*") {
    signers.add("*");
    return signers;
  }
  for (const entry of value.split(",")) {
    const address = entry.trim();
    if (address.length === 0) continue;
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
      throw new Error("BCOS_LOGICAL_SIGNERS must hold 20-byte addresses.");
    }
    signers.add(address.toLowerCase());
  }
  return signers;
}

/**
 * Whether the account may write the history of the chain. An empty set means
 * that the chain has no admission list, and `*` opens it explicitly.
 */
export function isLogicalSigner(signers: Set<string>, address: string): boolean {
  if (signers.size === 0) return true;
  return signers.has("*") || signers.has(address.toLowerCase());
}

export async function deriveInboxState(
  db: D1Database,
  logicalChainIdValue: string | undefined,
  logicalSignersValue?: string,
  dexAddressesValue?: string,
  dosInboxAddress?: string,
): Promise<DerivedStateResult> {
  if (!logicalChainIdValue || !/^[1-9][0-9]*$/.test(logicalChainIdValue)) {
    throw new Error("BCOS_LOGICAL_CHAIN_ID is not configured.");
  }
  const logicalChainId = BigInt(logicalChainIdValue);
  if (logicalChainId > (1n << 256n) - 1n) {
    throw new Error("BCOS_LOGICAL_CHAIN_ID exceeds 256 bits.");
  }
  const logicalSigners = parseLogicalSigners(logicalSignersValue);

  // Both the owner (logical signer) and the bridge (DOS_INBOX_ADDRESS) are
  // allowed to call op=2 mintUsdt on the exchange.
  const authorizedMinters: string[] = [
    ...[...logicalSigners],
    ...(dosInboxAddress ? [dosInboxAddress] : []),
  ];

  const [checkpoint, transactionRows, genesisAccountRows, genesisStorageRows] = await Promise.all([
    db.prepare(
      "SELECT block_number, block_hash FROM indexer_checkpoints ORDER BY block_number DESC LIMIT 1",
    ).first<CheckpointRow>(),
    db.prepare(
      `SELECT event_key, event_data, block_number, block_hash, log_index, transaction_hash
       FROM inbox_events
       WHERE event_type = 'transaction'
       ORDER BY block_number ASC, log_index ASC, transaction_hash ASC`,
    ).all<IndexedTransactionRow>().then((result) => result.results),
    db.prepare(
      "SELECT address, balance, nonce, code FROM replay_genesis_accounts",
    ).all<AccountRow>().then((result) => result.results),
    db.prepare(
      "SELECT address, slot, value FROM replay_genesis_storage",
    ).all<StorageRow>().then((result) => result.results),
  ]);

  const checkpointBlock = checkpoint?.block_number ?? 0;
  const checkpointHash = checkpoint?.block_hash ?? `0x${"0".repeat(64)}`;
  const state = new StateManager();
  // The accounting of the exchange belongs to the state of the chain, so the
  // replay of a contract of the pool sees the same balances and the same
  // reserves as the chain does.
  const dex = createDexRuntimeForState(state, dexAddressesValue, authorizedMinters);
  const setup = state.beginTransaction();
  for (const account of genesisAccountRows) {
    const address = normalizeAddress(account.address);
    setup.setBalance(address, parseDatabaseUint(account.balance, "balance"));
    setup.setNonce(address, parseDatabaseUint(account.nonce, "nonce"));
    setup.setCode(address, parseHexBytes(account.code, "account code"));
  }
  for (const storage of genesisStorageRows) {
    setup.setStorage(
      normalizeAddress(storage.address),
      normalizeHexWord(storage.slot, "storage slot"),
      normalizeHexWord(storage.value, "storage value"),
    );
  }
  setup.commit();

  let logicalBlockNumber = 0n;
  let receipts = 0;
  const statements: D1PreparedStatement[] = [];
  const seenLogicalTransactionHashes = new Set<string>();
  const genesisParent = `0x${"0".repeat(64)}`;
  const genesisHash = derivedBlockHash(logicalChainId, 0n, genesisParent, Uint8Array.of());
  let parentBlockHash = genesisHash;
  statements.push(
    db.prepare(
      "DELETE FROM derived_transactions",
    ),
    db.prepare(
      "DELETE FROM derived_receipts",
    ),
    db.prepare(
      "DELETE FROM derived_blocks",
    ),
    db.prepare(
      "INSERT INTO derived_blocks (block_number, block_hash, parent_hash, block_json) VALUES (?, ?, ?, ?)",
    ).bind(
      0,
      genesisHash,
      genesisParent,
      JSON.stringify({ number: "0x0", hash: genesisHash, transactions: [] }),
    ),
  );

  for (const row of transactionRows) {
    let data: unknown;
    try {
      data = JSON.parse(row.event_data);
    } catch {
      throw new Error("Stored transaction event data is malformed.");
    }
    if (!isRecord(data) || typeof data.envelope !== "string") {
      throw new Error("Stored transaction event data is malformed.");
    }
    let decoded;
    try {
      decoded = decodeSignedTransaction(parseHexBytes(data.envelope, "transaction envelope"), logicalChainId);
    } catch (error) {
      if (error instanceof TransactionDecodeError) continue;
      throw error;
    }
    if (decoded.hash !== row.event_key.toLowerCase()) continue;
    // A signed envelope proves who signed it, not that the signer belongs
    // to the chain. Only the accounts of the chain may write the history.
    if (!isLogicalSigner(logicalSigners, decoded.sender)) {
      continue;
    }
    // The same signed envelope can be submitted in multiple BSC carrier
    // transactions. Canonicalize it to its first finalized occurrence so a
    // replay cannot create duplicate logical blocks/receipts or poison the
    // derived_transactions primary key.
    if (seenLogicalTransactionHashes.has(decoded.hash)) continue;
    seenLogicalTransactionHashes.add(decoded.hash);

    logicalBlockNumber += 1n;
    const root = state.beginTransaction();
    let success = false;
    let contractAddress: string | null = null;
    const logs: unknown[] = [];
    let gasUsed = intrinsicGas(decoded.data, decoded.to === null);
    let receiptStatus = 0;

    try {
      const txEffectivePrice = effectivePrice(decoded.gasPrice, decoded.maxFeePerGas, decoded.maxPriorityFeePerGas);
      if (root.getNonce(decoded.sender) !== decoded.nonce) throw new Error("Nonce mismatch.");
      const maxCost = decoded.gasLimit * txEffectivePrice;
      if (root.getBalance(decoded.sender) < maxCost + decoded.value) {
        throw new Error("Insufficient balance.");
      }
      if (decoded.gasLimit < gasUsed) throw new Error("Intrinsic gas too high.");

      root.setNonce(decoded.sender, decoded.nonce + 1n);
      root.setBalance(decoded.sender, root.getBalance(decoded.sender) - maxCost);
      const nested = root.beginNestedTransaction();

      try {
        if (decoded.to === null) {
          contractAddress = derivedContractAddress(decoded.sender, decoded.nonce);
          nested.setCode(contractAddress, decoded.data);
          nested.transfer(decoded.sender, contractAddress, decoded.value);
          gasUsed += BigInt(decoded.data.length) * 200n;
          if (gasUsed > decoded.gasLimit) throw new Error("Out of gas.");
        } else {
          nested.transfer(decoded.sender, decoded.to, decoded.value);
          const code = nested.getCode(decoded.to);
          if (code.length > 0) {
            const executionGas = new GasMeter(decoded.gasLimit - intrinsicGas(decoded.data, false));
            const result = executeComInTransaction(nested, code, executionGas, {
              dex,
              call: {
                calldata: decoded.data,
                contractAddress: decoded.to,
                sender: decoded.sender,
                origin: decoded.sender,
                value: decoded.value,
                blockNumber: logicalBlockNumber,
                timestamp: logicalBlockNumber,
              },
            });
            gasUsed += executionGas.used;
            for (const log of result.logs ?? []) {
              logs.push({
                address: normalizeAddress(log.address),
                topics: log.topics,
                data: bytesToHex(log.data),
              });
            }
          }
        }
        nested.commit();
        success = true;
        receiptStatus = 1;
      } catch {
        nested.rollback();
      }

      const effectiveGasPrice = effectivePrice(
        decoded.gasPrice,
        decoded.maxFeePerGas,
        decoded.maxPriorityFeePerGas,
      );
      const actualFee = gasUsed * effectiveGasPrice;
      root.setBalance(decoded.sender, root.getBalance(decoded.sender) + maxCost - actualFee);
      root.setBalance(FEE_RECIPIENT, root.getBalance(FEE_RECIPIENT) + actualFee);
      root.commit();
    } catch {
      root.rollback();
    }

    const parentHash = parentBlockHash;
    const blockHash = derivedBlockHash(logicalChainId, logicalBlockNumber, parentHash, Uint8Array.from(
      hexToBytes(decoded.hash),
    ));
    const effectiveGasPrice = effectivePrice(
      decoded.gasPrice,
      decoded.maxFeePerGas,
      decoded.maxPriorityFeePerGas,
    );
    const receipt = {
      transactionHash: decoded.hash,
      transactionIndex: "0x0",
      blockHash,
      blockNumber: `0x${logicalBlockNumber.toString(16)}`,
      from: decoded.sender,
      to: decoded.to,
      cumulativeGasUsed: `0x${gasUsed.toString(16)}`,
      gasUsed: `0x${gasUsed.toString(16)}`,
      contractAddress: success ? contractAddress : null,
      // An event carries the place of the block and the index of the event,
      // the way a bot that follows a pool expects it.
      logs: logs.map((log, index) => ({
        ...(log as Record<string, unknown>),
        blockHash,
        blockNumber: `0x${logicalBlockNumber.toString(16)}`,
        transactionHash: decoded.hash,
        transactionIndex: "0x0",
        logIndex: `0x${index.toString(16)}`,
        removed: false,
      })),
      status: `0x${receiptStatus}`,
      effectiveGasPrice: `0x${effectiveGasPrice.toString(16)}`,
    };
    const block = {
      number: `0x${logicalBlockNumber.toString(16)}`,
      hash: blockHash,
      parentHash,
      transactions: [decoded.hash],
      gasUsed: `0x${gasUsed.toString(16)}`,
    };
    statements.push(
      db.prepare(
        `INSERT INTO derived_transactions
          (hash, block_number, transaction_index, sender, recipient, nonce, gas_limit, gas_used,
           effective_gas_price, value, input, status, receipt_json)
         VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        decoded.hash,
        Number(logicalBlockNumber),
        decoded.sender,
        decoded.to,
        decoded.nonce.toString(10),
        `0x${decoded.gasLimit.toString(16)}`,
        `0x${gasUsed.toString(16)}`,
        `0x${effectiveGasPrice.toString(16)}`,
        `0x${decoded.value.toString(16)}`,
        bytesToHex(decoded.data),
        receiptStatus,
        JSON.stringify(receipt),
      ),
      db.prepare(
        `INSERT INTO derived_receipts
          (transaction_hash, block_number, block_hash, status, receipt_json)
         VALUES (?, ?, ?, ?, ?)`,
      ).bind(decoded.hash, Number(logicalBlockNumber), blockHash, receiptStatus, JSON.stringify(receipt)),
      db.prepare(
        "INSERT INTO derived_blocks (block_number, block_hash, parent_hash, block_json) VALUES (?, ?, ?, ?)",
      ).bind(Number(logicalBlockNumber), blockHash, parentHash, JSON.stringify(block)),
    );
    receipts += 1;
    parentBlockHash = blockHash;
  }

  statements.push(
    db.prepare(
      `INSERT INTO derived_state_meta
        (id, state_schema, vm_version, logical_block_number, checkpoint_block_number, checkpoint_block_hash)
       VALUES (1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         state_schema = excluded.state_schema,
         vm_version = excluded.vm_version,
         logical_block_number = excluded.logical_block_number,
         checkpoint_block_number = excluded.checkpoint_block_number,
         checkpoint_block_hash = excluded.checkpoint_block_hash`,
    ).bind(
      STATE_SCHEMA,
      VM_VERSION,
      Number(logicalBlockNumber),
      checkpointBlock,
      checkpointHash,
    ),
  );

  statements.push(...createPersistAccountStatements(db, state));
  await batchStatements(db, statements);

  return {
    logicalBlocks: Number(logicalBlockNumber),
    transactions: transactionRows.length,
    receipts,
    checkpointBlock,
    checkpointHash,
    stateRoot: state.getStateRoot(),
  };
}

function createPersistAccountStatements(
  db: D1Database,
  state: StateManager,
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [
    // The storage of a contract points at its account, so it goes first.
    db.prepare("DELETE FROM contract_storage"),
    db.prepare("DELETE FROM accounts"),
  ];

  for (const account of state.getAllAccounts()) {
    statements.push(
      db.prepare(
        "INSERT INTO accounts (address, balance, nonce, code) VALUES (?, ?, ?, ?)",
      ).bind(
        account.address,
        account.balance.toString(10),
        account.nonce.toString(10),
        bytesToHex(account.code),
      ),
    );
    for (const [slot, value] of account.storage) {
      statements.push(
        db.prepare(
          "INSERT INTO contract_storage (address, slot, value) VALUES (?, ?, ?)",
        ).bind(account.address, slot, value),
      );
    }
  }
  return statements;
}

function intrinsicGas(data: Uint8Array, creation: boolean): bigint {
  let gas = creation ? 53_000n : 21_000n;
  for (const byte of data) gas += byte === 0 ? 4n : 16n;
  return gas;
}

function effectivePrice(
  gasPrice: bigint | undefined,
  maxFee: bigint | undefined,
  priorityFee: bigint | undefined,
): bigint {
  if (gasPrice !== undefined) {
    if (gasPrice < BASE_FEE) throw new Error("Gas price below base fee.");
    return gasPrice;
  }
  if (maxFee === undefined || priorityFee === undefined) throw new Error("Missing fee fields.");
  if (maxFee < BASE_FEE) throw new Error("Max fee below base fee.");
  const target = BASE_FEE + priorityFee;
  return maxFee < target ? maxFee : target;
}

function derivedContractAddress(sender: string, nonce: bigint): string {
  const senderBytes = hexToBytes(sender);
  const nonceBytes = bigintBytes(nonce);
  return bytesToHex(keccak256AddressInput(Uint8Array.from([...encodeRlp([senderBytes, nonceBytes])])));
}

function keccak256AddressInput(value: Uint8Array): Uint8Array {
  const digest = keccak256Hex(value).slice(2);
  return hexToBytes(`0x${digest.slice(24)}`);
}

function derivedBlockHash(
  chainId: bigint,
  blockNumber: bigint,
  parentHash: string,
  transactionHash: Uint8Array,
): string {
  return keccak256Hex(encodeRlp([
    bigintBytes(chainId),
    bigintBytes(blockNumber),
    hexToBytes(parentHash),
    transactionHash,
  ]));
}

function parseDatabaseUint(value: string, name: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`Stored ${name} is malformed.`);
  return BigInt(value);
}

function parseHexBytes(value: unknown, name: string): Uint8Array {
  if (typeof value !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) {
    throw new TypeError(`${name} must be an even-length 0x-prefixed hex string.`);
  }
  return hexToBytes(value);
}

function hexToBytes(value: string): Uint8Array {
  const hex = value.slice(2);
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function normalizeHexWord(value: string, name: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) throw new TypeError(`${name} is malformed.`);
  return value.toLowerCase();
}

function bigintBytes(value: bigint): Uint8Array {
  if (value === 0n) return new Uint8Array();
  const bytes: number[] = [];
  for (let current = value; current > 0n; current >>= 8n) bytes.unshift(Number(current & 0xffn));
  return Uint8Array.from(bytes);
}

function bytesToHex(bytes: Uint8Array): string {
  let output = "0x";
  for (const byte of bytes) output += byte.toString(16).padStart(2, "0");
  return output;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function batchStatements(db: D1Database, statements: D1PreparedStatement[]): Promise<void> {
  for (let index = 0; index < statements.length; index += 100) {
    await db.batch(statements.slice(index, index + 100));
  }
}

/**
 * The latest StateSnapshotAnchored event stored in the inbox events. The anchor
 * names the BSC checkpoint at which a snapshot of the derived state was
 * confirmed, so it is the reference the derived state root is checked against.
 */
export async function loadLatestAnchoredSnapshot(
  db: D1Database,
): Promise<AnchoredSnapshot | null> {
  const row = await db.prepare(
    `SELECT event_key, event_data, transaction_hash
     FROM inbox_events
     WHERE event_type = 'snapshot'
     ORDER BY block_number DESC, log_index DESC
     LIMIT 1`,
  ).first<{ event_key: string; event_data: string; transaction_hash: string }>();
  if (row === null) return null;
  let data: unknown;
  try {
    data = JSON.parse(row.event_data);
  } catch {
    throw new Error("Stored snapshot event data is malformed.");
  }
  if (!isRecord(data)) throw new Error("Stored snapshot event data is malformed.");
  return {
    snapshotHash: row.event_key,
    checkpointBlock: Number(data.checkpointBlock),
    checkpointBlockHash: String(data.checkpointBlockHash),
    stateSchema: Number(data.stateSchema),
    vmVersion: Number(data.vmVersion),
    contentUri: String(data.contentUri),
    transactionHash: row.transaction_hash,
  };
}

/** Store the derived state root as a checkpoint at an anchored BSC block. */
export async function saveStateCheckpoint(
  db: D1Database,
  checkpoint: StateCheckpoint,
): Promise<void> {
  await db.prepare(
    `INSERT OR REPLACE INTO snapshot_checkpoints
      (block_number, block_hash, transaction_hash, state_root)
     VALUES (?, ?, ?, ?)`,
  ).bind(
    checkpoint.block_number,
    checkpoint.block_hash,
    checkpoint.transaction_hash,
    checkpoint.state_root,
  ).run();
}

/** The most recent stored state checkpoint, if any. */
export async function loadLatestStateCheckpoint(
  db: D1Database,
): Promise<StateCheckpoint | null> {
  const row = await db.prepare(
    `SELECT block_number, block_hash, transaction_hash, state_root
     FROM snapshot_checkpoints
     ORDER BY block_number DESC
     LIMIT 1`,
  ).first<StateCheckpoint>();
  return row ?? null;
}

/**
 * A safe reset of the derived state: every derived table, the account and
 * storage tables, and the stored checkpoints are cleared, so the next derive
 * rebuilds the state from the inbox events alone.
 */
export async function resetDerivedState(db: D1Database): Promise<void> {
  await batchStatements(db, [
    db.prepare("DELETE FROM derived_transactions"),
    db.prepare("DELETE FROM derived_receipts"),
    db.prepare("DELETE FROM derived_blocks"),
    db.prepare("DELETE FROM derived_state_meta"),
    db.prepare("DELETE FROM contract_storage"),
    db.prepare("DELETE FROM accounts"),
    db.prepare("DELETE FROM snapshot_checkpoints"),
  ]);
}

/**
 * Derive the state, checkpoint its root against the latest anchored snapshot,
 * and rebuild when the root diverges from the checkpoint the previous run
 * stored. A divergence means the inbox events behind the anchored snapshot
 * changed (a reorg), so the derived state is reset and rebuilt from them.
 */
export async function deriveAndCheckpointState(
  db: D1Database,
  logicalChainIdValue: string | undefined,
  logicalSignersValue?: string,
  dexAddressesValue?: string,
  dosInboxAddress?: string,
): Promise<SnapshotCheckpointOutcome> {
  const previous = await loadLatestStateCheckpoint(db);
  const anchor = await loadLatestAnchoredSnapshot(db);
  let result = await deriveInboxState(
    db,
    logicalChainIdValue,
    logicalSignersValue,
    dexAddressesValue,
    dosInboxAddress,
  );

  // The anchor is the last confirmed StateSnapshotAnchored checkpoint. When the
  // checkpoint the previous run stored belongs to the same anchor but the
  // freshly derived root no longer matches it, the events behind the anchor
  // changed, so the derived state is reset and rebuilt from the inbox events.
  const diverged =
    anchor !== null &&
    previous !== null &&
    previous.block_number === anchor.checkpointBlock &&
    previous.block_hash === anchor.checkpointBlockHash &&
    previous.state_root !== result.stateRoot;
  let rebuilt = false;
  if (diverged) {
    await resetDerivedState(db);
    result = await deriveInboxState(
      db,
      logicalChainIdValue,
      logicalSignersValue,
      dexAddressesValue,
      dosInboxAddress,
    );
    rebuilt = true;
  }

  if (anchor !== null) {
    await saveStateCheckpoint(db, {
      block_number: anchor.checkpointBlock,
      block_hash: anchor.checkpointBlockHash,
      transaction_hash: anchor.transactionHash,
      state_root: result.stateRoot,
    });
  }

  return { ...result, diverged, rebuilt };
}

import { keccak256Hex, normalizeAddress } from "bcos-rpc-node";
import { runArtifactGc, gcReorgedArtifacts } from "./artifact-gc.js";

const EVENT_SIGNATURES = {
  artifact: "ArtifactChunk(bytes32,bytes32,uint32,uint32,bytes)",
  transaction: "DosTransaction(bytes32,address,bytes)",
  snapshot: "StateSnapshotAnchored(bytes32,uint64,bytes32,uint32,uint32,string)",
} as const;
const EVENT_TOPICS = Object.fromEntries(
  Object.entries(EVENT_SIGNATURES).map(([name, signature]) => [
    name,
    keccak256Hex(new TextEncoder().encode(signature)),
  ]),
) as Record<keyof typeof EVENT_SIGNATURES, string>;
const MAX_REORG_CHECKPOINTS = 128;
const MAX_LOGS_PER_BATCH = 500;

export interface D1PreparedStatement {
  bind(...values: Array<string | number | null>): D1PreparedStatement;
  first<Row>(): Promise<Row | null>;
  all<Row>(): Promise<{ results: Row[] }>;
  run(): Promise<unknown>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown[]>;
}

export interface Env {
  DB: D1Database;
  BSC_RPC_URL?: string;
  /**
   * A second endpoint that carries its key in the path. It is a secret of
   * the worker, so the key never reaches the repository.
   */
  BCOS_RPC_URL_FALLBACK?: string;
  BSC_RPC_FALLBACK_URLS?: string;
  BSC_CHAIN_ID?: string;
  BCOS_LOGICAL_CHAIN_ID?: string;
  /**
   * The accounts that may sign the logical transactions of the chain. A
   * signed envelope of any other account is not part of the chain, so the
   * worker leaves it out of the derived state.
   */
  BCOS_LOGICAL_SIGNERS?: string;
  DOS_INBOX_ADDRESS?: string;
  BSC_START_BLOCK?: string;
  BSC_CONFIRMATIONS?: string;
  BSC_MAX_BLOCKS_PER_SYNC?: string;
  /**
   * How many ranges of blocks a single run may read. The limit of the
   * requests of one invocation of the worker decides how far the catch-up
   * gets in one run.
   */
  BSC_MAX_BATCHES_PER_SYNC?: string;
  /**
   * The addresses of the contracts of the exchange: the token and the pool.
   */
  BCOS_DEX_ADDRESSES?: string;
  /**
   * The token of the relayer that drains the queue of the logical
   * transactions submitted over `eth_sendRawTransaction`. The worker never
   * signs a logical transaction; the relayer pays the gas on BSC.
   */
  DOS_RELAYER_TOKEN?: string;
  /**
   * The Durable Object that holds the WebSocket subscriptions of the chain.
   */
  SUBSCRIPTION_HUB?: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}

interface RpcResponse {
  jsonrpc?: unknown;
  id?: unknown;
  result?: unknown;
  error?: {
    code?: unknown;
    message?: unknown;
  };
}

interface RpcLog {
  address?: unknown;
  blockNumber?: unknown;
  blockHash?: unknown;
  transactionHash?: unknown;
  logIndex?: unknown;
  topics?: unknown;
  data?: unknown;
  removed?: unknown;
}

interface IndexedEvent {
  type: "artifact_chunk" | "transaction" | "snapshot";
  key: string;
  data: Record<string, string | number>;
}

interface Checkpoint {
  block_number: number;
  block_hash: string;
}

interface IndexerConfig {
  chain_id: number;
  contract_address: string;
  start_block: number;
}

export interface SyncResult {
  indexedFromBlock: number | null;
  indexedToBlock: number | null;
  logsIndexed: number;
  rewoundToBlock: number | null;
  /**
   * The run stopped because a limit was reached, not because the chain was
   * read to its head. The next run continues from the checkpoint.
   */
  limitReached: boolean;
}

export async function syncInboxEvents(
  env: Env,
  fetcher: typeof fetch = fetch,
): Promise<SyncResult> {
  try {
    return await scanInboxEvents(env, fetcher);
  } catch (error) {
    if (!(error instanceof RpcLimitError)) throw error;
    // The limit was reached before or after the scan. The checkpoint keeps
    // the place, and the next run continues from there.
    console.log("BSC RPC limit reached; the run ends at the last block that was read.");
    return {
      indexedFromBlock: null,
      indexedToBlock: null,
      logsIndexed: 0,
      rewoundToBlock: null,
      limitReached: true,
    };
  }
}

async function scanInboxEvents(env: Env, fetcher: typeof fetch): Promise<SyncResult> {
  const config = readConfig(env);
  const rpc = createRpcClient(config.rpcUrls, fetcher);
  const actualChainId = parseRpcQuantity(await rpc("eth_chainId", []), "chain ID");
  if (actualChainId !== config.chainId) {
    throw new Error(`BSC RPC chain ID mismatch: expected ${config.chainId}, received ${actualChainId}.`);
  }

  const storedConfig = await env.DB.prepare(
    "SELECT chain_id, contract_address, start_block FROM indexer_config WHERE id = 1",
  ).first<IndexerConfig>();
  if (
    storedConfig !== null &&
    (storedConfig.chain_id !== config.chainId ||
      storedConfig.contract_address.toLowerCase() !== config.contractAddress ||
      storedConfig.start_block !== config.startBlock)
  ) {
    throw new Error("BSC indexer configuration changed; reset its D1 tables before continuing.");
  }

  const latestCheckpoint = await env.DB.prepare(
    "SELECT block_number, block_hash FROM indexer_checkpoints ORDER BY block_number DESC LIMIT 1",
  ).first<Checkpoint>();
  let cursor = config.startBlock - 1;
  let rewoundToBlock: number | null = null;

  if (latestCheckpoint !== null) {
    cursor = latestCheckpoint.block_number;
    const canonicalHash = await getBlockHash(rpc, cursor);
    if (canonicalHash !== latestCheckpoint.block_hash.toLowerCase()) {
      cursor = await findCommonCheckpoint(env.DB, rpc, latestCheckpoint, config.startBlock);
      rewoundToBlock = cursor;
      await env.DB.batch([
        env.DB.prepare("DELETE FROM inbox_events WHERE block_number > ?").bind(cursor),
        env.DB.prepare("DELETE FROM indexer_checkpoints WHERE block_number > ?").bind(cursor),
      ]);
      await gcReorgedArtifacts(env.DB, cursor);
    }
  }

  const head = await rpc("eth_blockNumber", []);
  const finalBlock = parseRpcQuantity(head, "head block") - config.confirmations;
  if (finalBlock <= cursor) {
    return {
      indexedFromBlock: null,
      indexedToBlock: null,
      logsIndexed: 0,
      rewoundToBlock,
      limitReached: false,
    };
  }

  let indexedFromBlock: number | null = null;
  let indexedToBlock: number | null = null;
  let logsIndexed = 0;
  // A single invocation of the worker may only make a limited number of
  // requests, so the catch-up is spread over the runs that follow. The
  // checkpoint keeps the place, and the next run continues from there.
  let batches = 0;
  let limitReached = false;
  while (cursor < finalBlock && batches < config.maxBatchesPerSync) {
    batches += 1;
    const fromBlock = cursor + 1;
    const toBlock = Math.min(finalBlock, cursor + config.maxBlocksPerSync);
    let rawLogs: unknown;
    let blockHash: string;
    try {
      // The logs and the hash of the block that ends the range travel in one
      // request, so a step of the scan costs one subrequest of the edge.
      const [logs, block] = await rpc.batch([
        {
          method: "eth_getLogs",
          params: [{
            address: config.contractAddress,
            fromBlock: toRpcQuantity(fromBlock),
            toBlock: toRpcQuantity(toBlock),
            topics: [[...Object.values(EVENT_TOPICS)]],
          }],
        },
        { method: "eth_getBlockByNumber", params: [toRpcQuantity(toBlock), false] },
      ]);
      rawLogs = logs;
      if (!isRecord(block)) throw new Error(`BSC RPC did not return block ${toBlock}.`);
      blockHash = requireBytes32(block.hash, "block hash");
    } catch (error) {
      if (!(error instanceof RpcLimitError)) throw error;
      // The limit of the endpoint or of the edge is reached. The run stops
      // at the block that was read last, the checkpoint keeps the place, and
      // the next run continues from there.
      limitReached = true;
      console.log("BSC RPC limit reached; the run stops at the last block that was read.", {
        fromBlock,
        toBlock,
      });
      break;
    }

    if (!Array.isArray(rawLogs)) throw new Error("BSC RPC returned malformed logs.");
    if (rawLogs.length > MAX_LOGS_PER_BATCH) {
      throw new Error(
        `BSC range returned more than ${MAX_LOGS_PER_BATCH} logs; lower BSC_MAX_BLOCKS_PER_SYNC.`,
      );
    }

    const events = rawLogs.map((rawLog) =>
      parseLog(rawLog, config.contractAddress, fromBlock, toBlock),
    );
    await verifyCanonicalLogBlocks(rpc, events);
    if ((await getBlockHash(rpc, toBlock)) !== blockHash) {
      throw new Error(`BSC chain changed while scanning block range ending at ${toBlock}.`);
    }
    events.sort((left, right) =>
      left.blockNumber - right.blockNumber ||
      left.logIndex - right.logIndex ||
      left.transactionHash.localeCompare(right.transactionHash),
    );

    const statements = events.map((event) =>
      env.DB.prepare(
        `INSERT INTO inbox_events
          (transaction_hash, log_index, block_number, block_hash, event_type, event_key, event_data)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(transaction_hash, log_index) DO UPDATE SET
           block_number = excluded.block_number,
           block_hash = excluded.block_hash,
           event_type = excluded.event_type,
           event_key = excluded.event_key,
           event_data = excluded.event_data`,
      ).bind(
        event.transactionHash,
        event.logIndex,
        event.blockNumber,
        event.blockHash,
        event.event.type,
        event.event.key,
        JSON.stringify(event.event.data),
      ),
    );
    statements.push(
      env.DB.prepare(
        "INSERT INTO indexer_config (id, chain_id, contract_address, start_block) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
      ).bind(config.chainId, config.contractAddress, config.startBlock),
      env.DB.prepare(
        "INSERT INTO indexer_checkpoints (block_number, block_hash) VALUES (?, ?) ON CONFLICT(block_number) DO UPDATE SET block_hash = excluded.block_hash",
      ).bind(toBlock, blockHash),
    );
    // Seed the artifacts table: mark new artifact ids as incomplete so that
    // runArtifactGc can promote them to active once all chunks arrive.
    for (const event of events) {
      if (event.event.type === "artifact_chunk") {
        const d = event.event.data as { artifactHash: string; chunkCount: number };
        statements.push(
          env.DB.prepare(`
            INSERT OR IGNORE INTO artifacts
              (artifact_id, artifact_hash, status, block_number, chunk_count)
            VALUES (?, ?, 'incomplete', ?, ?)
          `).bind(event.event.key, d.artifactHash, event.blockNumber, d.chunkCount),
        );
      }
    }
    await env.DB.batch(statements);

    indexedFromBlock ??= fromBlock;
    indexedToBlock = toBlock;
    logsIndexed += events.length;
    cursor = toBlock;
  }

  // Artifact lifecycle: activate complete artifacts, supersede stale versions,
  // and garbage-collect incomplete / old superseded entries.  Runs after every
  // sync pass so that GC keeps pace with indexing.
  if (indexedToBlock !== null) {
    await runArtifactGc(env.DB, indexedToBlock);
  }

  return { indexedFromBlock, indexedToBlock, logsIndexed, rewoundToBlock, limitReached };
}

export function decodeInboxEvent(topicsValue: unknown, dataValue: unknown): IndexedEvent {
  if (
    !Array.isArray(topicsValue) ||
    topicsValue.some((topic) => typeof topic !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(topic)) ||
    typeof dataValue !== "string" ||
    !/^0x(?:[0-9a-fA-F]{2})*$/.test(dataValue)
  ) {
    throw new TypeError("BSC inbox event has malformed topics or data.");
  }

  const topics = topicsValue as string[];
  const topic0 = topics[0]?.toLowerCase();
  const data = dataValue.slice(2).toLowerCase();

  if (topic0 === EVENT_TOPICS.artifact.toLowerCase()) {
    requireTopicCount(topics, 3);
    const chunkIndex = uint32(readWord(data, 0), "artifact chunk index");
    const chunkCount = uint32(readWord(data, 1), "artifact chunk count");
    const chunk = readDynamicBytes(data, readWord(data, 2));
    if (chunkCount === 0 || chunkCount > 4096 || chunkIndex >= chunkCount || chunk.length === 0 ||
      chunk.length > 12_000) {
      throw new TypeError("BSC artifact chunk violates the inbox contract limits.");
    }
    return {
      type: "artifact_chunk",
      key: requireBytes32(topics[1], "artifact ID"),
      data: {
        artifactHash: requireBytes32(topics[2], "artifact hash"),
        chunkIndex,
        chunkCount,
        data: chunk,
      },
    };
  }

  if (topic0 === EVENT_TOPICS.transaction.toLowerCase()) {
    requireTopicCount(topics, 3);
    const logicalHash = requireBytes32(topics[1], "logical transaction hash");
    const senderWord = requireBytes32(topics[2], "transaction sender").slice(2);
    if (!/^0{24}[0-9a-f]{40}$/.test(senderWord)) {
      throw new TypeError("BSC transaction sender topic is malformed.");
    }
    const envelope = readDynamicBytes(data, readWord(data, 0));
    if (envelope.length === 0 || envelope.length > 12_000) {
      throw new TypeError("BSC transaction envelope violates the inbox contract limits.");
    }
    if (keccak256Hex(hexToBytes(envelope)) !== logicalHash) {
      throw new TypeError("BSC transaction envelope does not match its logical hash.");
    }
    return {
      type: "transaction",
      key: logicalHash,
      data: {
        sender: `0x${senderWord.slice(24)}`,
        envelope,
      },
    };
  }

  if (topic0 === EVENT_TOPICS.snapshot.toLowerCase()) {
    requireTopicCount(topics, 2);
    const snapshotHash = requireBytes32(topics[1], "snapshot hash");
    const checkpointBlock = safeNumber(readWord(data, 0), "snapshot checkpoint block");
    const checkpointBlockHash = `0x${readWord(data, 1).toString(16).padStart(64, "0")}`;
    const stateSchema = uint32(readWord(data, 2), "snapshot schema");
    const vmVersion = uint32(readWord(data, 3), "snapshot VM version");
    const uriBytes = hexToBytes(readDynamicBytes(data, readWord(data, 4)));
    if (uriBytes.length === 0 || uriBytes.length > 200) {
      throw new TypeError("BSC snapshot URI violates the inbox contract limits.");
    }
    let contentUri: string;
    try {
      contentUri = new TextDecoder("utf-8", { fatal: true }).decode(uriBytes);
    } catch {
      throw new TypeError("BSC snapshot URI is not valid UTF-8.");
    }
    return {
      type: "snapshot",
      key: snapshotHash,
      data: {
        checkpointBlock,
        checkpointBlockHash,
        stateSchema,
        vmVersion,
        contentUri,
      },
    };
  }

  throw new TypeError("BSC RPC returned an event outside the DosInbox event set.");
}

interface ParsedLog {
  blockNumber: number;
  blockHash: string;
  transactionHash: string;
  logIndex: number;
  event: IndexedEvent;
}

function parseLog(
  value: unknown,
  expectedAddress: string,
  fromBlock: number,
  toBlock: number,
): ParsedLog {
  if (!isRecord(value)) throw new TypeError("BSC RPC returned a malformed log.");
  if (typeof value.address !== "string" || normalizeAddress(value.address) !== expectedAddress) {
    throw new TypeError("BSC RPC returned a log from an unexpected contract.");
  }
  const blockNumber = parseRpcQuantity(value.blockNumber, "log block number");
  if (blockNumber < fromBlock || blockNumber > toBlock) {
    throw new TypeError("BSC RPC returned a log outside the requested block range.");
  }
  if (value.removed === true) throw new TypeError("BSC RPC returned a removed log.");
  const blockHash = requireBytes32(value.blockHash, "log block hash");
  const transactionHash = requireBytes32(value.transactionHash, "log transaction hash");
  const logIndex = parseRpcQuantity(value.logIndex, "log index");
  const event = decodeInboxEvent(value.topics, value.data);
  return { blockNumber, blockHash, transactionHash, logIndex, event };
}

async function findCommonCheckpoint(
  db: D1Database,
  rpc: RpcClient,
  latest: Checkpoint,
  startBlock: number,
): Promise<number> {
  const { results } = await db.prepare(
    "SELECT block_number, block_hash FROM indexer_checkpoints WHERE block_number < ? ORDER BY block_number DESC LIMIT ?",
  ).bind(latest.block_number, MAX_REORG_CHECKPOINTS).all<Checkpoint>();
  for (const checkpoint of results) {
    if ((await getBlockHash(rpc, checkpoint.block_number)) === checkpoint.block_hash.toLowerCase()) {
      return checkpoint.block_number;
    }
  }
  if (results.length === MAX_REORG_CHECKPOINTS) {
    throw new Error("BSC reorganization exceeds the retained checkpoint window; operator recovery is required.");
  }
  return startBlock - 1;
}

async function verifyCanonicalLogBlocks(
  rpc: RpcClient,
  events: ParsedLog[],
): Promise<void> {
  const hashesByBlock = new Map<number, string>();
  for (const event of events) {
    const knownHash = hashesByBlock.get(event.blockNumber);
    if (knownHash !== undefined && knownHash !== event.blockHash) {
      throw new Error(`BSC RPC returned inconsistent hashes for block ${event.blockNumber}.`);
    }
    hashesByBlock.set(event.blockNumber, event.blockHash);
  }

  const entries = [...hashesByBlock.entries()];
  for (let offset = 0; offset < entries.length; offset += 10) {
    await Promise.all(entries.slice(offset, offset + 10).map(async ([blockNumber, expectedHash]) => {
      if ((await getBlockHash(rpc, blockNumber)) !== expectedHash) {
        throw new Error(`BSC RPC returned a log from a non-canonical block ${blockNumber}.`);
      }
    }));
  }
}

/**
 * The limit of an endpoint or of the edge is reached. The run stops at the
 * last block that was read, and the next run continues from there.
 */
export class RpcLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RpcLimitError";
  }
}

export interface RpcCall {
  method: string;
  params: unknown[];
}

export interface RpcClient {
  (method: string, params: unknown[]): Promise<unknown>;
  /**
   * A whole batch of calls in one request. For the edge of the network that
   * is one subrequest, and the gateway of the chain takes the array.
   */
  batch(calls: RpcCall[]): Promise<unknown[]>;
}

function createRpcClient(rpcUrls: string[], fetcher: typeof fetch): RpcClient {
  let id = 0;
  const call = async (method: string, params: unknown[]): Promise<unknown> => {
    const requestId = ++id;
    const results = await sendRpc(rpcUrls, fetcher, [
      { jsonrpc: "2.0", id: requestId, method, params },
    ]);
    return results[0];
  };
  const batch = async (calls: RpcCall[]): Promise<unknown[]> => {
    const startId = id + 1;
    id += calls.length;
    const payload = calls.map((item, index) => ({
      jsonrpc: "2.0",
      id: startId + index,
      method: item.method,
      params: item.params,
    }));
    return sendRpc(rpcUrls, fetcher, payload);
  };
  return Object.assign(call, { batch });
}

interface RpcRequestPayload {
  jsonrpc: string;
  id: number;
  method: string;
  params: unknown[];
}

async function sendRpc(
  rpcUrls: string[],
  fetcher: typeof fetch,
  payload: RpcRequestPayload[],
): Promise<unknown[]> {
  const failures: string[] = [];
  let limited = false;
  for (const rpcUrl of rpcUrls) {
    try {
      const response = await fetcher(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // One call travels as one object, and a batch travels as the array
        // of the calls. The gateway of the chain takes both.
        body: JSON.stringify(payload.length === 1 ? payload[0] : payload),
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        if (response.status === 429 || /too many subrequests/i.test(text)) {
          throw new RpcLimitError(
            `BSC RPC ${hostOf(rpcUrl)} refused the request with HTTP ${response.status}.`,
          );
        }
        throw new Error(`BSC RPC request failed with HTTP ${response.status}.`);
      }
      const body: unknown = await response.json();
      const entries = Array.isArray(body) ? body : [body];
      const results: unknown[] = new Array(payload.length).fill(undefined);
      for (const entry of entries) {
        if (!isRecord(entry)) throw new Error("BSC RPC returned a malformed JSON-RPC response.");
        const rpcResponse = entry as RpcResponse;
        if (rpcResponse.jsonrpc !== "2.0") {
          throw new Error("BSC RPC returned a malformed JSON-RPC response.");
        }
        const index = payload.findIndex((item) => item.id === rpcResponse.id);
        if (index < 0) throw new Error("BSC RPC returned a response for an unknown request.");
        if (rpcResponse.error !== undefined) {
          const code = typeof rpcResponse.error.code === "number" ? rpcResponse.error.code : "unknown";
          const message =
            typeof rpcResponse.error.message === "string" ? rpcResponse.error.message : "no message";
          if (
            code === 429 ||
            /too many requests|rate limit|limit exceeded|too many subrequests/i.test(message)
          ) {
            throw new RpcLimitError(`BSC RPC ${hostOf(rpcUrl)} refused the request: ${message}`);
          }
          throw new Error(`BSC RPC ${hostOf(rpcUrl)} returned error ${code}: ${message}`);
        }
        if (!Object.prototype.hasOwnProperty.call(rpcResponse, "result")) {
          throw new Error("BSC RPC response omitted its result.");
        }
        results[index] = rpcResponse.result;
      }
      return results;
    } catch (error) {
      // Another endpoint may still answer, so the limit of this one is
      // remembered and the next one is tried.
      if (error instanceof RpcLimitError) limited = true;
      failures.push(`${hostOf(rpcUrl)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (limited) {
    throw new RpcLimitError(`BSC RPC refused the request on every endpoint. ${failures.join(" | ")}`);
  }
  throw new Error(`BSC RPC request failed on every endpoint. ${failures.join(" | ")}`);
}

async function getBlockHash(rpc: RpcClient, blockNumber: number): Promise<string> {
  const block = await rpc("eth_getBlockByNumber", [toRpcQuantity(blockNumber), false]);
  if (!isRecord(block)) throw new Error(`BSC RPC did not return block ${blockNumber}.`);
  return requireBytes32(block.hash, "block hash");
}

function readConfig(env: Env): {
  rpcUrls: string[];
  chainId: number;
  contractAddress: string;
  startBlock: number;
  confirmations: number;
  maxBlocksPerSync: number;
  maxBatchesPerSync: number;
} {
  if (!env.BSC_RPC_URL) throw new Error("BSC_RPC_URL is not configured.");
  let rpcUrl: URL;
  try {
    rpcUrl = new URL(env.BSC_RPC_URL);
  } catch {
    throw new Error("BSC_RPC_URL must be a valid HTTPS URL.");
  }
  if (rpcUrl.protocol !== "https:") throw new Error("BSC_RPC_URL must use HTTPS.");

  if (!env.BSC_CHAIN_ID || !/^[1-9][0-9]*$/.test(env.BSC_CHAIN_ID)) {
    throw new Error("BSC_CHAIN_ID must be configured as a positive decimal integer.");
  }
  if (!env.DOS_INBOX_ADDRESS) throw new Error("DOS_INBOX_ADDRESS is not configured.");
  let contractAddress: string;
  try {
    contractAddress = normalizeAddress(env.DOS_INBOX_ADDRESS);
  } catch {
    throw new Error("DOS_INBOX_ADDRESS must be a 20-byte hex address.");
  }
  if (!env.BSC_START_BLOCK || !/^(0|[1-9][0-9]*)$/.test(env.BSC_START_BLOCK)) {
    throw new Error("BSC_START_BLOCK must be configured as a non-negative decimal integer.");
  }

  const rpcUrls = [rpcUrl.href];
  // A keyed endpoint is a secret of the worker, so it never reaches the
  // repository. It stands right after the first one.
  if (env.BCOS_RPC_URL_FALLBACK !== undefined) {
    const trimmed = env.BCOS_RPC_URL_FALLBACK.trim();
    if (trimmed !== "") {
      let fallbackUrl: URL;
      try {
        fallbackUrl = new URL(trimmed);
      } catch {
        throw new Error("BCOS_RPC_URL_FALLBACK must be a valid HTTPS URL.");
      }
      if (fallbackUrl.protocol !== "https:") {
        throw new Error("BCOS_RPC_URL_FALLBACK must use HTTPS.");
      }
      rpcUrls.push(fallbackUrl.href);
    }
  }
  if (env.BSC_RPC_FALLBACK_URLS !== undefined) {
    for (const value of env.BSC_RPC_FALLBACK_URLS.split(",")) {
      const trimmed = value.trim();
      if (trimmed === "") continue;
      let fallbackUrl: URL;
      try {
        fallbackUrl = new URL(trimmed);
      } catch {
        throw new Error("BSC_RPC_FALLBACK_URLS must contain valid HTTPS URLs.");
      }
      if (fallbackUrl.protocol !== "https:") throw new Error("BSC_RPC_FALLBACK_URLS URLs must use HTTPS.");
      rpcUrls.push(fallbackUrl.href);
    }
  }

  return {
    rpcUrls,
    chainId: parseDecimalSafeInteger(env.BSC_CHAIN_ID, "BSC_CHAIN_ID"),
    contractAddress,
    startBlock: parseDecimalSafeInteger(env.BSC_START_BLOCK, "BSC_START_BLOCK"),
    confirmations: parseBoundedInteger(env.BSC_CONFIRMATIONS ?? "15", 1, 100_000, "BSC_CONFIRMATIONS"),
    maxBlocksPerSync: parseBoundedInteger(env.BSC_MAX_BLOCKS_PER_SYNC ?? "100", 1, 2000, "BSC_MAX_BLOCKS_PER_SYNC"),
    maxBatchesPerSync: parseBoundedInteger(env.BSC_MAX_BATCHES_PER_SYNC ?? "10", 1, 500, "BSC_MAX_BATCHES_PER_SYNC"),
  };
}

/**
 * The host of an endpoint, without the path. A keyed endpoint carries its
 * secret in the path, and the secret never reaches a log.
 */
function hostOf(rpcUrl: string): string {
  try {
    return new URL(rpcUrl).host;
  } catch {
    return "unknown endpoint";
  }
}

function parseRpcQuantity(value: unknown, name: string): number {
  if (typeof value !== "string" || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) {
    throw new TypeError(`BSC RPC ${name} is not a canonical hex quantity.`);
  }
  return safeNumber(BigInt(value), name);
}

function toRpcQuantity(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("Block number is out of range.");
  return `0x${value.toString(16)}`;
}

function parseDecimalSafeInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new RangeError(`${name} is outside the safe integer range.`);
  }
  return parsed;
}

function parseBoundedInteger(value: string, minimum: number, maximum: number, name: string): number {
  const parsed = parseDecimalSafeInteger(value, name);
  if (parsed < minimum || parsed > maximum) {
    throw new RangeError(`${name} must be between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

function readWord(data: string, wordIndex: number): bigint {
  const start = wordIndex * 64;
  const word = data.slice(start, start + 64);
  if (word.length !== 64) throw new TypeError("BSC event data is truncated.");
  return BigInt(`0x${word}`);
}

function readDynamicBytes(data: string, offsetValue: bigint): string {
  const offset = safeNumber(offsetValue, "event data offset");
  if (offset % 32 !== 0 || offset < 32 || offset + 32 > data.length / 2) {
    throw new TypeError("BSC event has an invalid dynamic data offset.");
  }
  const length = safeNumber(readWord(data.slice(offset * 2), 0), "dynamic data length");
  const start = offset + 32;
  const paddedLength = Math.ceil(length / 32) * 32;
  if (start + paddedLength !== data.length / 2) {
    throw new TypeError("BSC event dynamic data has an invalid length.");
  }
  return `0x${data.slice(start * 2, (start + length) * 2)}`;
}

function uint32(value: bigint, name: string): number {
  if (value > 0xffff_ffffn) throw new TypeError(`${name} exceeds uint32.`);
  return Number(value);
}

function safeNumber(value: bigint, name: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new TypeError(`${name} exceeds the safe integer range.`);
  }
  return Number(value);
}

function requireTopicCount(topics: string[], expected: number): void {
  if (topics.length !== expected) throw new TypeError("BSC inbox event has an invalid topic count.");
}

function requireBytes32(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new TypeError(`BSC ${name} must be 32-byte hexadecimal.`);
  }
  return value.toLowerCase();
}

function hexToBytes(value: string): Uint8Array {
  const payload = value.slice(2);
  const bytes = new Uint8Array(payload.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(payload.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

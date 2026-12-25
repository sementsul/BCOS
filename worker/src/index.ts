import {
  DosCpu,
  executeComInTransaction,
  GasMeter,
  loadComProgram,
  MAX_COM_PROGRAM_SIZE,
  normalizeAddress,
  decodeSignedTransaction,
  TransactionDecodeError,
  keccak256Hex,
  ZERO_STORAGE_WORD,
} from "bcos-rpc-node";
import { syncInboxEvents, type Env } from "./indexer.js";
import { runArtifactGc } from "./artifact-gc.js";
import { deriveAndCheckpointState, isLogicalSigner, loadDerivedState, parseLogicalSigners } from "./state-executor.js";
import { SubscriptionHub } from "./subscriptions.js";

export { SubscriptionHub };

const JSON_RPC_VERSION = "2.0";
const DEFAULT_GAS_LIMIT = 100_000n;
// The fee of the logical chain. It is fixed by the replay: the base fee is
// 1 gwei and the fee of a transaction is its priority fee on top of that.
// These values are the ones the chain itself accepts, so a wallet that asks
// the worker for a price gets an answer that produces a valid envelope.
const LOGICAL_BASE_FEE = 1_000_000_000n;
const LOGICAL_MAX_PRIORITY_FEE_PER_GAS = 1_000_000_000n;
const LOGICAL_GAS_PRICE = LOGICAL_BASE_FEE + LOGICAL_MAX_PRIORITY_FEE_PER_GAS;
const DEFAULT_INSTRUCTION_LIMIT = 100_000;
const MAX_INSTRUCTION_LIMIT = 1_000_000;
const MAX_BODY_BYTES = 1_048_576;
const MAX_BATCH_SIZE = 10;
const MAX_U256 = (1n << 256n) - 1n;
const CACHEABLE_METHODS = new Set([
  "eth_blockNumber",
  "eth_getBalance",
  "eth_getCode",
  "eth_getStorageAt",
  "eth_getTransactionCount",
]);
/**
 * Methods that describe the settlement chain. The logical chain is derived
 * from the settlement chain, so the contracts that hold the inbox, the
 * manifest and the bridge live there, and a wallet that talks to the worker
 * has to be able to read and estimate them.
 */
const SETTLEMENT_METHODS = new Set([
  "eth_call",
  "eth_estimateGas",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_feeHistory",
  "eth_getLogs",
]);
const ISOLATE_CACHE_TTL_MS = 2_000;
const CACHE_API_TTL_SECONDS = 3;

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

const isolateCache = new Map<string, CacheEntry>();

export type { Env } from "./indexer.js";

type JsonRpcId = string | number | null;
type JsonRpcParams = Record<string, unknown> | unknown[];

interface JsonRpcRequest {
  jsonrpc: "2.0";
  method: string;
  params?: JsonRpcParams;
  id?: JsonRpcId;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: {
    code: number;
    message: string;
  };
}

class RpcFailure extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly status = 200,
  ) {
    super(message);
    this.name = "RpcFailure";
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
  scheduled(
    _event: unknown,
    env: Env,
    context: { waitUntil(promise: Promise<unknown>): void },
  ): void {
    context.waitUntil(
      syncInboxEvents(env)
        .then(async (result) => {
          const stateResult = await deriveAndCheckpointState(
            env.DB,
            env.BCOS_LOGICAL_CHAIN_ID,
            env.BCOS_LOGICAL_SIGNERS,
            env.BCOS_DEX_ADDRESSES,
            env.DOS_INBOX_ADDRESS,
          );
          console.log("BSC inbox index and derived state completed.", { ...result, stateResult });
        })
        .catch((error: unknown) => {
          console.error("BSC inbox index failed.", error);
          throw error;
        }),
    );
  },
};

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (pathname === "/ws") {
    // The sockets of the chain live in one Durable Object, so every
    // subscriber of the worker shares the same stream of derived blocks.
    if (env.SUBSCRIPTION_HUB === undefined) {
      return new Response("WebSocket subscriptions are not configured.", { status: 501 });
    }
    const id = env.SUBSCRIPTION_HUB.idFromName(`chain:${env.BCOS_LOGICAL_CHAIN_ID ?? "32902"}`);
    return env.SUBSCRIPTION_HUB.get(id).fetch(request);
  }
  if (pathname === "/probe") {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    // The endpoints of the settlement chain have to answer from the edge of
    // the network, not only from a machine. A public endpoint may refuse the
    // address of a data centre, and this path says which ones answer.
    let candidates: string[] = [];
    let method = "eth_chainId";
    let params: unknown[] = [];
    try {
      const body = JSON.parse(await request.text());
      if (isRecord(body) && Array.isArray(body.endpoints)) {
        candidates = body.endpoints.filter((value): value is string => typeof value === "string");
      }
      if (isRecord(body) && typeof body.method === "string") {
        method = body.method;
        params = Array.isArray(body.params) ? body.params : [];
      }
    } catch {
      candidates = [];
    }
    const results = [];
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      const started = Date.now();
      try {
        const response = await fetch(candidate, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        const payload = (await response.json()) as { result?: unknown; error?: { code?: number; message?: string } };
        results.push({
          endpoint: candidate,
          ok: payload.error === undefined,
          chainId: payload.result ?? null,
          error: payload.error ? `${payload.error.code ?? "?"}: ${payload.error.message ?? ""}` : null,
          ms: Date.now() - started,
        });
      } catch (error) {
        results.push({
          endpoint: candidate,
          ok: false,
          chainId: null,
          error: error instanceof Error ? error.message : String(error),
          ms: Date.now() - started,
        });
      }
    }
    return jsonResponse(200, { results });
  }
  if (pathname === "/sync") {
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    // The indexer also runs on the schedule. This path runs it on demand, so
    // that an operator does not have to wait for the next tick.
    try {
      const result = await syncInboxEvents(env);
      const stateResult = await deriveAndCheckpointState(
        env.DB,
        env.BCOS_LOGICAL_CHAIN_ID,
        env.BCOS_LOGICAL_SIGNERS,
        env.BCOS_DEX_ADDRESSES,
        env.DOS_INBOX_ADDRESS,
      );
      return jsonResponse(200, { sync: result, state: stateResult });
    } catch (error) {
      console.error("BSC inbox index failed.", error);
      return jsonResponse(500, { error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  if (pathname !== "/") {
    return new Response(null, { status: 404 });
  }

  let text: string;
  try {
    text = await readBody(request);
  } catch (error) {
    if (error instanceof RpcFailure && error.status === 413) {
      return jsonResponse(error.status, errorResponse(null, error.code, error.message));
    }
    console.error("Failed to read Worker RPC request.", error);
    return jsonResponse(400, errorResponse(null, -32603, "Internal error"));
  }

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return jsonResponse(400, errorResponse(null, -32700, "Parse error"));
  }

  try {
    const result = await processPayload(payload, env);
    await writeEdgeCache(request, payload, result);
    return result === undefined
      ? new Response(null, { status: 204 })
      : jsonResponse(200, result);
  } catch (error) {
    console.error("Unexpected Worker RPC failure.", error);
    return jsonResponse(200, errorResponse(null, -32603, "Internal error"));
  }
}

interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

function edgeCache(): EdgeCache | undefined {
  const globalCache = globalThis as { caches?: { default?: EdgeCache } };
  return globalCache.caches?.default;
}

function isCacheableRequest(payload: unknown): boolean {
  if (Array.isArray(payload)) {
    return payload.length > 0 && payload.every(isCacheableRequest);
  }
  if (!isRecord(payload)) return false;
  return typeof payload.method === "string" && CACHEABLE_METHODS.has(payload.method);
}

async function writeEdgeCache(
  request: Request,
  requestPayload: unknown,
  responsePayload: unknown,
): Promise<void> {
  const cache = edgeCache();
  if (cache === undefined || responsePayload === undefined) return;
  if (!isCacheableRequest(requestPayload)) return;
  const key = new Request(request.url, { method: "GET" });
  const response = jsonResponse(200, responsePayload);
  response.headers.set("Cache-Control", `public, max-age=${CACHE_API_TTL_SECONDS}`);
  try {
    await cache.put(key, response);
  } catch (error) {
    console.error("Worker edge cache write failed.", error);
  }
}

async function readBody(request: Request): Promise<string> {
  if (request.body === null) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.length;
    if (totalBytes > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new RpcFailure(-32005, "Request body exceeds the configured size limit.", 413);
    }
    chunks.push(value);
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(body);
}

async function processPayload(payload: unknown, env: Env): Promise<JsonRpcResponse | JsonRpcResponse[] | undefined> {
  if (!Array.isArray(payload)) return processRequest(payload, env);
  if (payload.length === 0 || payload.length > MAX_BATCH_SIZE) {
    return errorResponse(null, -32600, "Invalid Request");
  }

  const responses: JsonRpcResponse[] = [];
  for (const item of payload) {
    const response = await processRequest(item, env);
    if (response !== undefined) responses.push(response);
  }
  return responses.length === 0 ? undefined : responses;
}

async function processRequest(value: unknown, env: Env): Promise<JsonRpcResponse | undefined> {
  const record = isRecord(value) ? value : undefined;
  const hasId = record !== undefined && Object.prototype.hasOwnProperty.call(record, "id");
  const id = record?.id;

  if (record === undefined || record.jsonrpc !== JSON_RPC_VERSION || typeof record.method !== "string") {
    return errorResponse(isValidId(id) ? id : null, -32600, "Invalid Request");
  }
  if (
    record.params !== undefined &&
    !Array.isArray(record.params) &&
    !isRecord(record.params)
  ) {
    return errorResponse(isValidId(id) ? id : null, -32600, "Invalid Request");
  }
  if (hasId && !isValidId(id)) return errorResponse(null, -32600, "Invalid Request");

  const request: JsonRpcRequest = { jsonrpc: JSON_RPC_VERSION, method: record.method };
  if (record.params !== undefined) request.params = record.params;
  if (hasId && isValidId(id)) request.id = id;

  if (request.id === undefined) {
    try {
      await dispatch(request, env);
    } catch (error) {
      if (!(error instanceof RpcFailure)) {
        console.error("Unexpected Worker RPC notification failure.", error);
      }
    }
    return undefined;
  }

  try {
    const cacheKey = cacheKeyFor(request);
    const cached = cacheKey === undefined ? undefined : readIsolateCache(cacheKey);
    const result = cached === undefined ? await dispatch(request, env) : cached;
    if (cacheKey !== undefined && cached === undefined) writeIsolateCache(cacheKey, result);
    return { jsonrpc: JSON_RPC_VERSION, id: request.id, result };
  } catch (error) {
    if (error instanceof RpcFailure) {
      return errorResponse(request.id, error.code, error.message);
    }
    if (error instanceof Error && isExecutionErrorName(error.name)) {
      return errorResponse(request.id, -32000, error.message);
    }
    console.error("Unexpected Worker RPC method failure.", error);
    return errorResponse(request.id, -32603, "Internal error");
  }
}

/**
 * Forwards a call to the settlement chain, trying the configured endpoints in
 * order so that one throttled node does not take the worker down.
 */
async function forwardToSettlement(request: JsonRpcRequest, env: Env): Promise<unknown> {
  const urls = [
    env.BSC_RPC_URL,
    ...(env.BSC_RPC_FALLBACK_URLS?.split(",") ?? []),
  ]
    .map((value) => value?.trim())
    .filter((value): value is string => value !== undefined && value !== "");
  if (urls.length === 0) {
    throw new RpcFailure(-32603, "No settlement RPC endpoint is configured.");
  }
  let lastError: unknown;
  for (const url of urls) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: JSON_RPC_VERSION,
          id: request.id ?? 1,
          method: request.method,
          params: request.params ?? [],
        }),
      });
      const payload = (await response.json()) as {
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      if (payload.error !== undefined) {
        throw new RpcFailure(
          payload.error.code ?? -32603,
          payload.error.message ?? "The settlement chain refused the call.",
        );
      }
      return payload.result ?? null;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new RpcFailure(-32603, "Settlement RPC failed.");
}

async function dispatch(request: JsonRpcRequest, env: Env): Promise<unknown> {
  if (request.method === "web3_clientVersion") {
    return "bcos-worker-rpc/0.1.0-emulator-subset";
  }
  if (request.method === "net_version") {
    // The decimal chain ID, as net_version is a legacy string method.
    return (env.BCOS_LOGICAL_CHAIN_ID ?? "32902").replace(/^0x/i, "");
  }
  if (request.method === "eth_syncing") {
    return false;
  }
  if (request.method === "eth_chainId") {
    // The worker serves the logical chain, not the settlement chain.
    const logicalChainId = env.BCOS_LOGICAL_CHAIN_ID ?? "32902";
    return toHexQuantity(BigInt(logicalChainId));
  }
  if (request.method === "eth_gasPrice") {
    // The fee of the logical chain, not the fee of the settlement chain:
    // the base fee of the replay is 1 gwei, so a wallet that takes the price
    // of BSC (0.05 gwei) would build an envelope the chain rejects as
    // "Gas price below base fee".
    return toHexQuantity(LOGICAL_GAS_PRICE);
  }
  if (request.method === "eth_maxPriorityFeePerGas") {
    return toHexQuantity(LOGICAL_MAX_PRIORITY_FEE_PER_GAS);
  }
  if (request.method === "eth_feeHistory") {
    return getLogicalFeeHistory(request.params);
  }
  if (SETTLEMENT_METHODS.has(request.method)) {
    // A call to a contract of the logical chain is served here; a call to a
    // contract of the settlement chain, such as the inbox, goes there.
    if (request.method === "eth_call" && (await isLogicalContract(request, env))) {
      return callLogicalContract(request, env);
    }
    if (request.method === "eth_getLogs" && (await hasLogicalLogs(env))) {
      return getLogicalLogs(request, env);
    }
    if (request.method === "eth_estimateGas" && (await isLogicalTransaction(request, env))) {
      return estimateLogicalGas(request, env);
    }
    return forwardToSettlement(request, env);
  }
  if (request.method === "eth_blockNumber") {
    const meta = await env.DB.prepare(
      "SELECT logical_block_number FROM derived_state_meta WHERE id = 1",
    ).first<{ logical_block_number: number }>();
    return toHexQuantity(BigInt(meta?.logical_block_number ?? 0));
  }
  if (request.method === "eth_getTransactionReceipt") {
    const [hash] = getExactPositionalParams(request.params, 1);
    const parsedHash = parseInboxHash(hash);
    const row = await env.DB.prepare(
      "SELECT receipt_json FROM derived_receipts WHERE transaction_hash = ?",
    ).bind(parsedHash).first<{ receipt_json: string }>();
    return row === null ? null : parseStoredEventData(row.receipt_json);
  }
  if (request.method === "eth_getTransactionByHash") {
    const [hash] = getExactPositionalParams(request.params, 1);
    const parsedHash = parseInboxHash(hash);
    const row = await env.DB.prepare(
      "SELECT receipt_json FROM derived_receipts WHERE transaction_hash = ?",
    ).bind(parsedHash).first<{ receipt_json: string }>();
    if (row === null) return null;
    const receipt = parseStoredEventData(row.receipt_json);
    if (!isRecord(receipt)) throw new Error("Stored derived receipt is malformed.");
    const tx = await env.DB.prepare(
      "SELECT sender, recipient, nonce, gas_limit, gas_used, effective_gas_price, value, input, status FROM derived_transactions WHERE hash = ?",
    ).bind(parsedHash).first<Record<string, string | number | null>>();
    if (tx === null) return null;
    return {
      hash: parsedHash,
      blockHash: receipt.blockHash,
      blockNumber: receipt.blockNumber,
      transactionIndex: "0x0",
      from: tx.sender,
      to: tx.recipient,
      nonce: toHexQuantity(BigInt(tx.nonce as string)),
      gas: tx.gas_limit,
      gasPrice: tx.effective_gas_price,
      value: tx.value,
      input: tx.input,
    };
  }
  if (request.method === "eth_getBlockByNumber") {
    const [selector, fullTransactions] = getExactPositionalParams(request.params, 2);
    if (typeof fullTransactions !== "boolean") {
      throw new RpcFailure(-32602, "The fullTransactions parameter must be a boolean.");
    }
    if (selector !== "latest" && !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(String(selector))) {
      throw new RpcFailure(-32602, "Unsupported block selector.");
    }
    const meta = await env.DB.prepare(
      "SELECT logical_block_number FROM derived_state_meta WHERE id = 1",
    ).first<{ logical_block_number: number }>();
    const latest = meta?.logical_block_number ?? 0;
    const blockNumber = selector === "latest" ? latest : Number(BigInt(String(selector)));
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 0 || blockNumber > latest) return null;
    const row = await env.DB.prepare(
      "SELECT block_json FROM derived_blocks WHERE block_number = ?",
    ).bind(blockNumber).first<{ block_json: string }>();
    return row === null ? null : parseStoredEventData(row.block_json);
  }
  if (request.method === "eth_getBlockByHash") {
    const [hash, fullTransactions] = getExactPositionalParams(request.params, 2);
    if (typeof fullTransactions !== "boolean") {
      throw new RpcFailure(-32602, "The fullTransactions parameter must be a boolean.");
    }
    const parsedHash = parseInboxHash(hash);
    const row = await env.DB.prepare(
      "SELECT block_json FROM derived_blocks WHERE block_hash = ?",
    ).bind(parsedHash).first<{ block_json: string }>();
    return row === null ? null : parseStoredEventData(row.block_json);
  }
  if (request.method === "eth_sendRawTransaction") {
    const [raw] = getExactPositionalParams(request.params, 1);
    return submitLogicalTransaction(raw, env);
  }
  if (request.method === "bcos_simulateCom") {
    return simulateCom(request.params);
  }
  if (request.method === "bcos_getInboxEvents") {
    return getInboxEvents(request.params, env);
  }
  if (request.method === "bcos_getDecodedTransaction") {
    return getDecodedTransaction(request.params, env);
  }
  if (request.method === "bcos_getVerifiedArtifact") {
    return getVerifiedArtifact(request.params, env);
  }
  if (request.method === "bcos_executeArtifact") {
    return executeArtifact(request.params, env);
  }
  if (request.method === "bcos_gcArtifacts") {
    const checkpoint = await env.DB.prepare(
      "SELECT MAX(block_number) AS block_number FROM indexer_checkpoints",
    ).first<{ block_number: number | null }>();
    const currentBlock = checkpoint?.block_number ?? 0;
    return runArtifactGc(env.DB, currentBlock);
  }
  if (request.method === "bcos_getPendingTransactions") {
    return getPendingTransactions(request.params, env);
  }
  if (request.method === "eth_getBalance") {
    const [address] = getPositionalParams(request.params, 2);
    const row = await env.DB.prepare("SELECT balance FROM accounts WHERE address = ?")
      .bind(parseAddress(address))
      .first<{ balance: string }>();
    return toHexQuantity(parseDatabaseUint(row?.balance ?? "0", "balance"));
  }
  if (request.method === "eth_getTransactionCount") {
    const [address] = getPositionalParams(request.params, 2);
    const row = await env.DB.prepare("SELECT nonce FROM accounts WHERE address = ?")
      .bind(parseAddress(address))
      .first<{ nonce: string }>();
    return toHexQuantity(parseDatabaseUint(row?.nonce ?? "0", "nonce"));
  }
  if (request.method === "eth_getCode") {
    const [address] = getPositionalParams(request.params, 2);
    const row = await env.DB.prepare("SELECT code FROM accounts WHERE address = ?")
      .bind(parseAddress(address))
      .first<{ code: string }>();
    const code = row?.code ?? "0x";
    if (!/^0x(?:[0-9a-fA-F]{2})*$/.test(code)) {
      throw new Error("Stored account code is malformed.");
    }
    return code.toLowerCase();
  }
  if (request.method === "eth_getStorageAt") {
    const [address, slot] = getPositionalParams(request.params, 3);
    const parsedAddress = parseAddress(address);
    const storageKey = parseStorageSlot(slot);
    const row = await env.DB.prepare(
      "SELECT value FROM contract_storage WHERE address = ? AND slot = ?",
    )
      .bind(parsedAddress, storageKey)
      .first<{ value: string }>();
    const value = row?.value ?? ZERO_STORAGE_WORD;
    if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
      throw new Error("Stored storage value is malformed.");
    }
    return value.toLowerCase();
  }
  throw new RpcFailure(-32601, "Method not found");
}

/**
 * Accepts a signed logical transaction from a wallet and puts it into the
 * queue that the relayer drains into the settlement chain.
 *
 * The worker never signs and never holds a key: it validates the envelope
 * for the logical chain, checks that the sender belongs to the chain, and
 * stores the raw bytes. A relayer takes the queue, pays the gas on BSC and
 * publishes the envelope through `DosInbox.submitTransaction`; the envelope
 * becomes canonical only when the indexer derives it. Resubmitting the same
 * bytes is harmless: the hash is the key of the queue and the logical chain
 * keeps one canonical occurrence.
 */
async function submitLogicalTransaction(rawValue: unknown, env: Env): Promise<string> {
  const raw = parseHexBytes(rawValue, "rawTransaction");
  if (raw.length === 0 || raw.length > 12_000) {
    throw new RpcFailure(-32602, "The raw transaction must be 1 to 12000 bytes.");
  }
  if (!env.BCOS_LOGICAL_CHAIN_ID || !/^[1-9][0-9]*$/.test(env.BCOS_LOGICAL_CHAIN_ID)) {
    throw new RpcFailure(-32000, "BCOS_LOGICAL_CHAIN_ID is not configured.");
  }
  const chainId = BigInt(env.BCOS_LOGICAL_CHAIN_ID);
  if (chainId > MAX_U256) {
    throw new RpcFailure(-32000, "BCOS_LOGICAL_CHAIN_ID exceeds 256 bits.");
  }
  let decoded: ReturnType<typeof decodeSignedTransaction>;
  try {
    decoded = decodeSignedTransaction(raw, chainId);
  } catch (error) {
    if (error instanceof TransactionDecodeError) {
      throw new RpcFailure(-32000, `The transaction is not valid for chain ${chainId}: ${error.message}`);
    }
    throw error;
  }
  const logicalSigners = parseLogicalSigners(env.BCOS_LOGICAL_SIGNERS);
  if (!isLogicalSigner(logicalSigners, decoded.sender)) {
    throw new RpcFailure(-32000, "The sender is not a member of the logical chain.");
  }
  const head = await env.DB.prepare(
    "SELECT logical_block_number FROM derived_state_meta WHERE id = 1",
  ).first<{ logical_block_number: number }>();
  if ((head?.logical_block_number ?? 0) === 0) {
    throw new RpcFailure(-32000, "The chain has not indexed a logical block yet.");
  }
  const sender = decoded.sender.toLowerCase();
  const account = await env.DB.prepare(
    "SELECT nonce, balance FROM accounts WHERE address = ?",
  ).bind(sender).first<{ nonce: string; balance: string }>();
  if (account === null) {
    // The replay rejects a transaction whose sender is not an account of the
    // chain, so the relayer would pay the BSC carrier gas for nothing. A
    // new sender is funded first with fund-logical-account.mjs.
    throw new RpcFailure(
      -32000,
      "The sender has no account on the chain; fund it before submitting.",
    );
  }
  const nonce = parseDatabaseUint(account.nonce, "nonce");
  if (decoded.nonce !== nonce) {
    throw new RpcFailure(
      -32000,
      `Nonce mismatch: the chain expects ${nonce}, the transaction carries ${decoded.nonce}.`,
    );
  }
  const balance = parseDatabaseUint(account.balance, "balance");
  const gasPrice = decoded.gasPrice ?? decoded.maxFeePerGas ?? 0n;
  if (balance < decoded.gasLimit * gasPrice + decoded.value) {
    throw new RpcFailure(-32000, "Insufficient balance for the transaction.");
  }
  if (gasPrice < LOGICAL_BASE_FEE) {
    throw new RpcFailure(-32000, "Gas price is below the base fee of the logical chain.");
  }
  await env.DB.prepare(
    `INSERT INTO pending_transactions
      (hash, sender, recipient, nonce, gas_limit, max_fee_per_gas, max_priority_fee_per_gas,
       gas_price, value, input, envelope, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(hash) DO NOTHING`,
  ).bind(
    decoded.hash,
    sender,
    decoded.to,
    decoded.nonce.toString(10),
    decoded.gasLimit.toString(10),
    decoded.maxFeePerGas === undefined ? null : decoded.maxFeePerGas.toString(10),
    decoded.maxPriorityFeePerGas === undefined ? null : decoded.maxPriorityFeePerGas.toString(10),
    decoded.gasPrice === undefined ? null : decoded.gasPrice.toString(10),
    decoded.value.toString(10),
    bytesToHex(decoded.data),
    bytesToHex(raw),
    Date.now(),
  ).run();
  return decoded.hash;
}

/**
 * The queued logical transactions for the relayer. Each entry carries the
 * exact envelope to publish, so the relayer never has to re-encode or sign
 * anything.
 */
async function getPendingTransactions(
  paramsValue: JsonRpcParams | undefined,
  env: Env,
): Promise<unknown> {
  const params = getObjectParams(paramsValue);
  const limit = params.limit === undefined ? 50 : parseSafeInteger(params.limit, "limit", 1000);
  const rows = await env.DB.prepare(
    `SELECT p.hash, p.sender, p.recipient, p.nonce, p.gas_limit, p.value, p.envelope, p.received_at
     FROM pending_transactions p
     LEFT JOIN derived_transactions d ON d.hash = p.hash
     WHERE d.hash IS NULL
     ORDER BY p.received_at ASC LIMIT ?`,
  ).bind(limit).all<Record<string, string | number | null>>();
  return {
    transactions: rows.results.map((row) => ({
      hash: row.hash,
      from: row.sender,
      to: row.recipient,
      nonce: row.nonce,
      gasLimit: row.gas_limit,
      value: row.value,
      envelope: row.envelope,
      receivedAt: row.received_at,
    })),
  };
}

/**
 * The fee history of the logical chain. The base fee of the replay is fixed,
 * so every block carries the same base fee, and the reward at every
 * percentile is the priority fee that the chain accepts. A wallet that builds
 * a fee from this history gets a price the chain accepts.
 */
function getLogicalFeeHistory(paramsValue: JsonRpcParams | undefined): unknown {
  if (!Array.isArray(paramsValue) || paramsValue.length < 2 || paramsValue.length > 3) {
    throw new RpcFailure(-32602, "Expected block count, newest block, and optional reward percentiles.");
  }
  const blockCount = parseHexQuantity(paramsValue[0], "block count");
  if (blockCount < 1n || blockCount > 1024n) {
    throw new RpcFailure(-32602, "block count must be between 0x1 and 0x400.");
  }
  const percentiles = paramsValue.length === 3 ? paramsValue[2] : undefined;
  if (
    percentiles !== undefined &&
    (!Array.isArray(percentiles) ||
      percentiles.length > 100 ||
      percentiles.some((value, index) =>
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 0 ||
        value > 100 ||
        (index > 0 && value < (percentiles[index - 1] as number)),
      ))
  ) {
    throw new RpcFailure(-32602, "reward percentiles must be an ascending array of up to 100 numbers from 0 to 100.");
  }
  const count = Number(blockCount);
  const baseFeePerGas = Array.from({ length: count + 1 }, () => toHexQuantity(LOGICAL_BASE_FEE));
  const gasUsedRatio = Array.from({ length: count }, () => 0);
  return {
    oldestBlock: "0x0",
    baseFeePerGas,
    gasUsedRatio,
    ...(percentiles === undefined
      ? {}
      : {
          reward: Array.from({ length: count }, () =>
            Array.from({ length: (percentiles as unknown[]).length }, () =>
              toHexQuantity(LOGICAL_MAX_PRIORITY_FEE_PER_GAS),
            ),
          ),
        }),
  };
}

interface InboxEventRow {
  transaction_hash: string;
  log_index: number;
  block_number: number;
  block_hash: string;
  event_type: string;
  event_key: string;
  event_data: string;
}

interface InboxEventCursor {
  blockNumber: number;
  logIndex: number;
  transactionHash: string;
}

async function getVerifiedArtifact(
  paramsValue: JsonRpcParams | undefined,
  env: Env,
): Promise<unknown> {
  const artifactId = getArtifactId(paramsValue);
  const rows = await env.DB.prepare(
    `SELECT event_key, event_data
     FROM inbox_events
     WHERE event_type = 'artifact_chunk' AND event_key = ?`,
  ).bind(artifactId).all<InboxEventRow>();

  if (rows.results.length === 0) return null;
  const chunks = new Map<number, { artifactHash: string; chunkCount: number; bytes: Uint8Array }>();
  let expectedHash: string | undefined;
  let expectedCount: number | undefined;

  for (const row of rows.results) {
    const data = parseStoredEventData(row.event_data);
    if (!isRecord(data) ||
      typeof data.artifactHash !== "string" ||
      typeof data.chunkIndex !== "number" ||
      typeof data.chunkCount !== "number" ||
      typeof data.data !== "string") {
      throw new Error("Stored BSC artifact chunk is malformed.");
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(data.artifactHash)) {
      throw new Error("Stored artifact hash is malformed.");
    }
    const artifactHash = data.artifactHash.toLowerCase();
    if (expectedHash === undefined) expectedHash = artifactHash;
    if (artifactHash !== expectedHash) {
      throw new RpcFailure(-32000, "Artifact contains conflicting chunk hashes.");
    }
    if (!Number.isSafeInteger(data.chunkIndex) ||
      data.chunkIndex < 0 ||
      !Number.isSafeInteger(data.chunkCount) ||
      data.chunkCount < 1 ||
      data.chunkCount > 4096 ||
      data.chunkIndex >= data.chunkCount) {
      throw new RpcFailure(-32000, "Artifact chunk metadata is malformed.");
    }
    if (expectedCount === undefined) expectedCount = data.chunkCount;
    if (data.chunkCount !== expectedCount) {
      throw new RpcFailure(-32000, "Artifact contains conflicting chunk counts.");
    }
    if (chunks.has(data.chunkIndex)) {
      throw new RpcFailure(-32000, "Artifact contains duplicate chunk indexes.");
    }
    const bytes = parseHexBytes(data.data, "artifact chunk");
    if (bytes.length === 0 || bytes.length > 12_000) {
      throw new RpcFailure(-32000, "Artifact chunk size is invalid.");
    }
    chunks.set(data.chunkIndex, { artifactHash, chunkCount: data.chunkCount, bytes });
  }

  if (expectedCount === undefined || expectedHash === undefined) return null;
  if (chunks.size !== expectedCount) {
    throw new RpcFailure(-32000, `Artifact is incomplete: received ${chunks.size} of ${expectedCount} chunks.`);
  }

  const payloadParts: Uint8Array[] = [];
  for (let index = 0; index < expectedCount; index += 1) {
    const chunk = chunks.get(index);
    if (chunk === undefined) {
      throw new RpcFailure(-32000, `Artifact is missing chunk ${index}.`);
    }
    payloadParts.push(chunk.bytes);
  }
  const payload = concatHexBytes(payloadParts);
  const computedHash = keccak256Hex(payload);
  if (computedHash !== expectedHash) {
    throw new RpcFailure(-32000, "Artifact content hash does not match the on-chain manifest.");
  }

  return {
    artifactId,
    artifactHash: expectedHash,
    chunkCount: expectedCount,
    byteLength: payload.length,
    data: bytesToHex(payload),
  };
}

async function executeArtifact(
  paramsValue: JsonRpcParams | undefined,
  env: Env,
): Promise<unknown> {
  const params = getObjectParams(paramsValue);
  const artifactId = getArtifactId(params);
  const artifact = await getVerifiedArtifact({ artifactId }, env);
  if (artifact === null) {
    throw new RpcFailure(-32000, "Verified artifact is not available.");
  }
  if (!isRecord(artifact) || typeof artifact.data !== "string") {
    throw new Error("Verified artifact response is malformed.");
  }
  if (artifact.data.length > 2 + MAX_COM_PROGRAM_SIZE * 2) {
    throw new RpcFailure(-32000, "Artifact exceeds the portable COM program size.");
  }
  return simulateCom({
    code: artifact.data,
    commandTail: params.commandTail,
    gasLimit: params.gasLimit,
    instructionLimit: params.instructionLimit,
  });
}

function getArtifactId(paramsValue: JsonRpcParams | undefined): string {
  const params = getObjectParams(paramsValue);
  if (typeof params.artifactId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(params.artifactId)) {
    throw new RpcFailure(-32602, "artifactId must be a 32-byte 0x-prefixed hex value.");
  }
  return params.artifactId.toLowerCase();
}

function concatHexBytes(parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

async function getInboxEvents(
  paramsValue: JsonRpcParams | undefined,
  env: Env,
): Promise<unknown> {
  const params = getObjectParams(paramsValue);
  const limit = params.limit === undefined ? 50 : parseSafeInteger(params.limit, "limit", 100);
  const fromBlock = params.fromBlock === undefined
    ? 0
    : parseSafeBlockNumber(params.fromBlock, "fromBlock");
  const cursor = params.cursor === undefined ? undefined : parseCursor(params.cursor);
  const eventType = params.eventType;
  if (
    eventType !== undefined &&
    eventType !== "artifact_chunk" &&
    eventType !== "transaction" &&
    eventType !== "snapshot"
  ) {
    throw new RpcFailure(-32602, "eventType must be artifact_chunk, transaction, or snapshot.");
  }
  const eventKey = params.eventKey;
  if (eventKey !== undefined && (typeof eventKey !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(eventKey))) {
    throw new RpcFailure(-32602, "eventKey must be a 32-byte 0x-prefixed hex value.");
  }

  const conditions: string[] = [];
  const values: Array<string | number> = [];
  if (cursor === undefined) {
    conditions.push("block_number >= ?");
    values.push(fromBlock);
  } else {
    conditions.push(
      "(block_number > ? OR (block_number = ? AND (log_index > ? OR (log_index = ? AND transaction_hash > ?))))",
    );
    values.push(
      cursor.blockNumber,
      cursor.blockNumber,
      cursor.logIndex,
      cursor.logIndex,
      cursor.transactionHash,
    );
  }
  if (eventType !== undefined) {
    conditions.push("event_type = ?");
    values.push(eventType);
  }
  if (eventKey !== undefined) {
    conditions.push("event_key = ?");
    values.push(eventKey.toLowerCase());
  }

  const result = await env.DB.prepare(
    `SELECT transaction_hash, log_index, block_number, block_hash, event_type, event_key, event_data
     FROM inbox_events WHERE ${conditions.join(" AND ")}
     ORDER BY block_number ASC, log_index ASC, transaction_hash ASC LIMIT ?`,
  ).bind(...values, limit + 1).all<InboxEventRow>();
  const hasMore = result.results.length > limit;
  const rows = result.results.slice(0, limit);
  const events = rows.map((row) => ({
    blockNumber: toHexQuantity(BigInt(row.block_number)),
    blockHash: row.block_hash,
    transactionHash: row.transaction_hash,
    logIndex: toHexQuantity(BigInt(row.log_index)),
    type: row.event_type,
    key: row.event_key,
    data: parseStoredEventData(row.event_data),
  }));
  const last = rows[rows.length - 1];
  return {
    events,
    nextCursor: hasMore && last !== undefined
      ? createCursor({
        blockNumber: last.block_number,
        logIndex: last.log_index,
        transactionHash: last.transaction_hash,
      })
      : null,
  };
}

interface DecodedInboxTransactionRow {
  transaction_hash: string;
  log_index: number;
  block_number: number;
  block_hash: string;
  event_data: string;
}

async function getDecodedTransaction(
  paramsValue: JsonRpcParams | undefined,
  env: Env,
): Promise<unknown> {
  const params = getObjectParams(paramsValue);
  if (typeof params.hash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(params.hash)) {
    throw new RpcFailure(-32602, "hash must be a 32-byte 0x-prefixed hex value.");
  }
  if (!env.BCOS_LOGICAL_CHAIN_ID || !/^[1-9][0-9]*$/.test(env.BCOS_LOGICAL_CHAIN_ID)) {
    throw new RpcFailure(-32000, "BCOS_LOGICAL_CHAIN_ID is not configured.");
  }
  const chainId = BigInt(env.BCOS_LOGICAL_CHAIN_ID);
  if (chainId > MAX_U256) {
    throw new RpcFailure(-32000, "BCOS_LOGICAL_CHAIN_ID exceeds 256 bits.");
  }

  const transactionHash = params.hash.toLowerCase();
  const row = await env.DB.prepare(
    `SELECT transaction_hash, log_index, block_number, block_hash, event_data
     FROM inbox_events
     WHERE event_type = 'transaction' AND event_key = ?
     ORDER BY block_number ASC, log_index ASC, transaction_hash ASC
     LIMIT 1`,
  ).bind(transactionHash).first<DecodedInboxTransactionRow>();
  if (row === null) return null;

  const eventData = parseStoredEventData(row.event_data);
  if (!isRecord(eventData) || typeof eventData.sender !== "string" || typeof eventData.envelope !== "string") {
    throw new Error("Stored BSC transaction event data is malformed.");
  }
  const rawTransaction = parseHexBytes(eventData.envelope, "stored transaction envelope");
  let decoded: ReturnType<typeof decodeSignedTransaction>;
  try {
    decoded = decodeSignedTransaction(rawTransaction, chainId);
  } catch (error) {
    if (error instanceof TransactionDecodeError) {
      throw new RpcFailure(-32000, `Anchored envelope is not a valid BCOS transaction: ${error.message}`);
    }
    throw error;
  }
  if (decoded.hash !== transactionHash) {
    throw new Error("Stored transaction envelope does not match its indexed logical hash.");
  }
  const logicalSigners = parseLogicalSigners(env.BCOS_LOGICAL_SIGNERS);
  if (!isLogicalSigner(logicalSigners, decoded.sender)) {
    throw new RpcFailure(-32000, "The envelope was signed by an account outside the logical chain.");
  }

  return {
    hash: decoded.hash,
    type: decoded.type === "legacy" ? "0x0" : "0x2",
    chainId: toHexQuantity(decoded.chainId),
    nonce: toHexQuantity(decoded.nonce),
    from: decoded.sender,
    to: decoded.to,
    value: toHexQuantity(decoded.value),
    gas: toHexQuantity(decoded.gasLimit),
    input: bytesToHex(decoded.data),
    ...(decoded.gasPrice === undefined ? {} : { gasPrice: toHexQuantity(decoded.gasPrice) }),
    ...(decoded.maxFeePerGas === undefined ? {} : {
      maxFeePerGas: toHexQuantity(decoded.maxFeePerGas),
      maxPriorityFeePerGas: toHexQuantity(decoded.maxPriorityFeePerGas!),
    }),
    carrier: {
      transactionHash: row.transaction_hash,
      blockHash: row.block_hash,
      blockNumber: toHexQuantity(BigInt(row.block_number)),
      logIndex: toHexQuantity(BigInt(row.log_index)),
      submitter: parseAddress(eventData.sender),
    },
  };
}

function parseSafeBlockNumber(value: unknown, name: string): number {
  const parsed = parseHexQuantity(value, name);
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RpcFailure(-32602, `${name} exceeds the safe block-number range.`);
  }
  return Number(parsed);
}

function parseCursor(value: unknown): InboxEventCursor {
  if (typeof value !== "string" || value.length > 512) {
    throw new RpcFailure(-32602, "cursor must be a valid encoded event cursor.");
  }
  try {
    const parsed: unknown = JSON.parse(atob(value));
    if (
      !isRecord(parsed) ||
      typeof parsed.blockNumber !== "number" ||
      !Number.isSafeInteger(parsed.blockNumber) ||
      parsed.blockNumber < 0 ||
      typeof parsed.logIndex !== "number" ||
      !Number.isSafeInteger(parsed.logIndex) ||
      parsed.logIndex < 0 ||
      typeof parsed.transactionHash !== "string" ||
      !/^0x[0-9a-fA-F]{64}$/.test(parsed.transactionHash)
    ) {
      throw new Error("invalid cursor fields");
    }
    return {
      blockNumber: parsed.blockNumber,
      logIndex: parsed.logIndex,
      transactionHash: parsed.transactionHash.toLowerCase(),
    };
  } catch {
    throw new RpcFailure(-32602, "cursor must be a valid encoded event cursor.");
  }
}

function createCursor(cursor: InboxEventCursor): string {
  return btoa(JSON.stringify(cursor));
}

function parseStoredEventData(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error("Stored BSC inbox event data is malformed.");
  }
}

function simulateCom(paramsValue: JsonRpcParams | undefined): unknown {
  const params = getObjectParams(paramsValue);
  const code = parseHexBytes(params.code, "code");
  if (code.length > MAX_COM_PROGRAM_SIZE) {
    throw new RpcFailure(-32602, `COM code exceeds ${MAX_COM_PROGRAM_SIZE} bytes.`);
  }
  const commandTail = params.commandTail === undefined
    ? undefined
    : parseHexBytes(params.commandTail, "commandTail");
  if (commandTail !== undefined && commandTail.length > 126) {
    throw new RpcFailure(-32602, "commandTail cannot exceed 126 bytes.");
  }

  const gasLimit = params.gasLimit === undefined
    ? DEFAULT_GAS_LIMIT
    : parseHexQuantity(params.gasLimit, "gasLimit");
  const instructionLimit = params.instructionLimit === undefined
    ? DEFAULT_INSTRUCTION_LIMIT
    : parseSafeInteger(params.instructionLimit, "instructionLimit", MAX_INSTRUCTION_LIMIT);
  const loaded = loadComProgram(code, { commandTail });
  const gas = new GasMeter(gasLimit);
  const cpu = new DosCpu(loaded.memory, gas, { registers: loaded.registers });
  const instructionCount = cpu.run(instructionLimit);

  return {
    halted: cpu.halted,
    instructionCount,
    gasUsed: toHexQuantity(gas.used),
    registers: Object.fromEntries(
      Object.entries(cpu.registers).map(([name, value]) => [name, toHexQuantity(BigInt(value))]),
    ),
  };
}

function getObjectParams(params: JsonRpcParams | undefined): Record<string, unknown> {
  if (params === undefined) return {};
  if (!isRecord(params)) throw new RpcFailure(-32602, "Expected named object parameters.");
  return params;
}

/**
 * The positional parameters of a read method. The trailing block tag is
 * optional: a standard client omits it and means the latest state, and a
 * tag other than `latest` is refused, because the worker serves the derived
 * head only.
 */
function getPositionalParams(params: JsonRpcParams | undefined, length: number): unknown[] {
  if (!Array.isArray(params) || params.length < length - 1 || params.length > length) {
    throw new RpcFailure(-32602, `Expected exactly ${length} positional parameters.`);
  }
  const tag = params.length === length ? params[length - 1] : undefined;
  if (tag !== undefined && tag !== "latest") {
    throw new RpcFailure(-32602, "Only the latest indexed state is available.");
  }
  return params;
}

function getExactPositionalParams(
  params: JsonRpcParams | undefined,
  length: number,
): unknown[] {
  if (!Array.isArray(params) || params.length !== length) {
    throw new RpcFailure(-32602, `Expected exactly ${length} positional parameters.`);
  }
  return params;
}

function parseInboxHash(value: unknown): string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new RpcFailure(-32602, "Hash must be exactly 32 bytes of 0x-prefixed hexadecimal.");
  }
  return value.toLowerCase();
}

function parseAddress(value: unknown): string {
  if (typeof value !== "string") throw new RpcFailure(-32602, "Invalid account address.");
  try {
    return normalizeAddress(value);
  } catch {
    throw new RpcFailure(-32602, "Address must be a 20-byte 0x-prefixed hex string.");
  }
}

function parseDatabaseUint(value: string, name: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`Stored ${name} is malformed.`);
  const parsed = BigInt(value);
  if (parsed > MAX_U256) throw new Error(`Stored ${name} exceeds 256 bits.`);
  return parsed;
}

function parseHexBytes(value: unknown, name: string): Uint8Array {
  if (typeof value !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) {
    throw new RpcFailure(-32602, `${name} must be a 0x-prefixed even-length hex string.`);
  }
  const bytes = new Uint8Array((value.length - 2) / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(2 + index * 2, 4 + index * 2), 16);
  }
  return bytes;
}

function parseHexQuantity(value: unknown, name: string): bigint {
  if (typeof value !== "string" || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) {
    throw new RpcFailure(-32602, `${name} must be a canonical 0x-prefixed hex quantity.`);
  }
  const result = BigInt(value);
  if (result > ((1n << 256n) - 1n)) {
    throw new RpcFailure(-32602, `${name} must fit in 32 bytes.`);
  }
  return result;
}

/**
 * Accepts the storage slot as either a canonical quantity or a 32-byte
 * storage word, because wallets and standard libraries send the padded form.
 */
function parseStorageSlot(value: unknown): string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new RpcFailure(-32602, "storage slot must be a 0x-prefixed hex value.");
  }
  if (value.length > 66) {
    throw new RpcFailure(-32602, "storage slot must fit in 32 bytes.");
  }
  const slotNumber = BigInt(value);
  if (slotNumber > ((1n << 256n) - 1n)) {
    throw new RpcFailure(-32602, "storage slot must fit in 32 bytes.");
  }
  return `0x${slotNumber.toString(16).padStart(64, "0")}`;
}

function parseSafeInteger(value: unknown, name: string, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) {    throw new RpcFailure(-32602, `${name} must be an integer from 1 to ${maximum}.`);
  }
  return value;
}

function toHexQuantity(value: bigint): string {
  return `0x${value.toString(16)}`;
}

function bytesToHex(bytes: Uint8Array): string {
  let output = "0x";
  for (const byte of bytes) output += byte.toString(16).padStart(2, "0");
  return output;
}

/**
 * Whether the target of a call is a contract of the logical chain, which the
 * derived state holds, rather than a contract of the settlement chain.
 */
async function isLogicalContract(request: JsonRpcRequest, env: Env): Promise<boolean> {
  const [callValue] = getPositionalParams(request.params, 2);
  if (!isRecord(callValue)) return false;
  const row = await env.DB.prepare(
    "SELECT code FROM accounts WHERE address = ?",
  ).bind(parseAddress(callValue.to)).first<{ code: string }>();
  return (row?.code ?? "0x") !== "0x";
}

/**
 * Whether the chain holds events at all. A bot that asks for the logs of
 * the settlement chain still gets them from there.
 */
async function hasLogicalLogs(env: Env): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM derived_receipts",
  ).first<{ total: number }>();
  return (row?.total ?? 0) > 0;
}

/**
 * Whether the transaction of an estimate names a contract of the logical
 * chain. A transfer of the native asset is estimated here as well, because
 * the account it names belongs to the chain.
 */
async function isLogicalTransaction(request: JsonRpcRequest, env: Env): Promise<boolean> {
  const [transaction] = getPositionalParams(request.params, 2);
  if (!isRecord(transaction)) return false;
  if (transaction.to === undefined || transaction.to === null) return false;
  const row = await env.DB.prepare(
    "SELECT code FROM accounts WHERE address = ?",
  ).bind(parseAddress(transaction.to)).first<{ code: string }>();
  return row !== null;
}

/**
 * The events of the logical chain, read from the derived receipts.
 */
async function getLogicalLogs(request: JsonRpcRequest, env: Env): Promise<unknown> {
  const params = Array.isArray(request.params) ? request.params : [];
  const filter = isRecord(params[0]) ? params[0] : {};
  const head = Number(await env.DB.prepare(
    "SELECT logical_block_number FROM derived_state_meta WHERE id = 1",
  ).first<{ logical_block_number: number }>().then((row) => row?.logical_block_number ?? 0));
  const fromBlock = parseBlockTag(filter.fromBlock, 0);
  const toBlock = parseBlockTag(filter.toBlock, head);
  const address = filter.address === undefined
    ? undefined
    : parseAddress(filter.address).toLowerCase();
  const topics = Array.isArray(filter.topics) ? filter.topics : undefined;

  const rows = await env.DB.prepare(
    `SELECT receipt_json FROM derived_receipts
     WHERE block_number >= ? AND block_number <= ?
     ORDER BY block_number ASC`,
  ).bind(fromBlock, toBlock).all<{ receipt_json: string }>();
  const logs: unknown[] = [];
  for (const row of rows.results) {
    const receipt = parseStoredEventData(row.receipt_json);
    const receiptLogs = isRecord(receipt) && Array.isArray(receipt.logs) ? receipt.logs : [];
    for (const log of receiptLogs) {
      if (!isRecord(log)) continue;
      if (address !== undefined && String(log.address).toLowerCase() !== address) continue;
      if (topics !== undefined && !matchesTopics(log.topics, topics)) continue;
      logs.push(log);
    }
  }
  return logs;
}

/**
 * Whether the topics of an event match the filter of a request. A filter
 * holds one entry per topic: a value, or a list of values, and null leaves
 * the topic open.
 */
function matchesTopics(eventTopics: unknown, filter: unknown[]): boolean {
  if (!Array.isArray(eventTopics)) return false;
  for (let index = 0; index < filter.length; index += 1) {
    const wanted = filter[index];
    if (wanted === null || wanted === undefined) continue;
    const actual = eventTopics[index];
    if (actual === undefined) return false;
    if (Array.isArray(wanted)) {
      if (!wanted.some((value) => String(value).toLowerCase() === String(actual).toLowerCase())) {
        return false;
      }
    } else if (String(wanted).toLowerCase() !== String(actual).toLowerCase()) {
      return false;
    }
  }
  return true;
}

function parseBlockTag(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (value === "latest" || value === "pending" || value === "safe" || value === "finalized") {
    return fallback;
  }
  if (value === "earliest") return 0;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === "string" && /^0x[0-9a-fA-F]+$/.test(value)) {
    return Number(BigInt(value));
  }
  throw new RpcFailure(-32602, "The block number of a filter must be a quantity.");
}

/**
 * The gas of a transaction of the logical chain: the intrinsic gas and the
 * gas of the program that runs.
 */
async function estimateLogicalGas(request: JsonRpcRequest, env: Env): Promise<string> {
  const [transaction] = getPositionalParams(request.params, 2);
  if (!isRecord(transaction)) {
    throw new RpcFailure(-32602, "The transaction must be an object.");
  }
  const to = transaction.to === undefined || transaction.to === null
    ? null
    : parseAddress(transaction.to);
  const data = parseHexBytes(transaction.data ?? transaction.input ?? "0x", "data");
  const from = transaction.from === undefined
    ? "0x0000000000000000000000000000000000000000"
    : parseAddress(transaction.from);
  const value = transaction.value === undefined
    ? 0n
    : parseHexQuantity(transaction.value, "value");
  const { state, dex } = await loadDerivedState(env.DB, env.BCOS_DEX_ADDRESSES);
  const root = state.beginTransaction();
  let intrinsicGas = to === null ? 53_000n : 21_000n;
  for (const byte of data) intrinsicGas += byte === 0 ? 4n : 16n;
  if (to === null) {
    return toHexQuantity(intrinsicGas + BigInt(data.length) * 200n);
  }
  const code = root.getCode(to);
  if (code.length === 0) {
    return toHexQuantity(intrinsicGas);
  }
  const gas = new GasMeter(10_000_000n);
  executeComInTransaction(root, code, gas, {
    dex,
    call: {
      calldata: data,
      contractAddress: to,
      sender: from,
      origin: from,
      value,
      blockNumber: 0n,
      timestamp: 0n,
    },
  });
  return toHexQuantity(intrinsicGas + gas.used);
}

/**
 * Runs a call against the state that the derived tables hold, so a wallet
 * reads the same balances, storage and reserves as the chain.
 */
async function callLogicalContract(request: JsonRpcRequest, env: Env): Promise<string> {
  const [callValue] = getPositionalParams(request.params, 2);
  if (!isRecord(callValue)) {
    throw new RpcFailure(-32602, "The call transaction must be an object.");
  }
  const to = parseAddress(callValue.to);
  const from = callValue.from === undefined
    ? "0x0000000000000000000000000000000000000000"
    : parseAddress(callValue.from);
  const data = parseHexBytes(callValue.data ?? callValue.input ?? "0x", "data");
  const value = callValue.value === undefined
    ? 0n
    : parseHexQuantity(callValue.value, "value");
  const { state, dex } = await loadDerivedState(env.DB, env.BCOS_DEX_ADDRESSES);
  const transaction = state.beginTransaction();
  const code = transaction.getCode(to);
  if (code.length === 0) return "0x";
  const gas = new GasMeter(10_000_000n);
  const result = executeComInTransaction(transaction, code, gas, {
    dex,
    call: {
      calldata: data,
      contractAddress: to,
      sender: from,
      origin: from,
      value,
      blockNumber: 0n,
      timestamp: 0n,
    },
  });
  return `0x${Buffer.from(result.returnData ?? new Uint8Array()).toString("hex")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cacheKeyFor(request: JsonRpcRequest): string | undefined {
  if (!CACHEABLE_METHODS.has(request.method)) return undefined;
  return `${request.method}:${JSON.stringify(request.params ?? null)}`;
}

function readIsolateCache(key: string): unknown {
  const entry = isolateCache.get(key);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= Date.now()) {
    isolateCache.delete(key);
    return undefined;
  }
  return entry.value;
}

function writeIsolateCache(key: string, value: unknown): void {
  if (isolateCache.size >= 512) isolateCache.clear();
  isolateCache.set(key, { value, expiresAt: Date.now() + ISOLATE_CACHE_TTL_MS });
}

function isValidId(value: unknown): value is JsonRpcId {
  return value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value));
}

function isExecutionErrorName(name: string): boolean {
  return name === "OutOfGasError" ||
    name === "InstructionLimitError" ||
    name === "UnsupportedInterruptError" ||
    name === "UnsupportedOpcodeError";
}

function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: JSON_RPC_VERSION, id, error: { code, message } };
}

function jsonResponse(status: number, payload: unknown): Response {
  return Response.json(payload, {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

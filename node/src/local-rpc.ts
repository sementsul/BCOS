import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";

import {
  CpuDivideError,
  DosCpu,
  InstructionLimitError,
  UnsupportedInterruptError,
  UnsupportedOpcodeError,
} from "./cpu.js";
import { GasMeter, OutOfGasError } from "./gas-meter.js";
import { loadComProgram, MAX_COM_PROGRAM_SIZE } from "./dos-program.js";
import { executeComInTransaction } from "./sdk.js";
import { normalizeAddress, StateManager } from "./state.js";
import { LocalChain, LocalTransactionError } from "./local-chain.js";
import { BcosDex, createDexRuntime } from "./dex.js";
import type { DexRuntime } from "./int60.js";
import { assertU256 } from "./u256.js";

const JSON_RPC_VERSION = "2.0";
const DEFAULT_GAS_LIMIT = 100_000n;
const DEFAULT_INSTRUCTION_LIMIT = 100_000;
const MAX_INSTRUCTION_LIMIT = 1_000_000;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_MAX_BATCH_SIZE = 20;

type JsonRpcId = string | number | null;
type JsonRpcParams = Record<string, unknown> | unknown[];

interface JsonRpcRequest {
  jsonrpc: "2.0";
  method: string;
  params?: JsonRpcParams;
  id?: JsonRpcId;
}

interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
  };
}

export interface LocalRpcOptions {
  gasLimit?: bigint;
  instructionLimit?: number;
  maxBodyBytes?: number;
  maxBatchSize?: number;
  state?: StateManager;
  baseSnapshot?: Uint8Array;
  chainId?: bigint;
  blockGasLimit?: bigint;
  feeRecipient?: string;
  allocations?: Readonly<Record<string, bigint>>;
  engineJwtSecret?: string;
  /**
   * The contracts of the decentralised exchange, which a DOS contract
   * reaches through the system call 0Dh.
   */
  dex?: { usdtAddress: string; poolAddress: string };
}

class RpcFailure extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = "RpcFailure";
  }
}

export function createLocalRpcServer(options: LocalRpcOptions = {}): Server {
  const gasLimit = options.gasLimit ?? DEFAULT_GAS_LIMIT;
  const instructionLimit = options.instructionLimit ?? DEFAULT_INSTRUCTION_LIMIT;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
  const state = options.state ?? new StateManager();
  if (gasLimit < 0n) throw new RangeError("Gas limit cannot be negative.");
  assertPositiveInteger(instructionLimit, MAX_INSTRUCTION_LIMIT, "Instruction limit");
  assertPositiveInteger(maxBodyBytes, DEFAULT_MAX_BODY_BYTES, "Maximum request size");
  assertPositiveInteger(maxBatchSize, DEFAULT_MAX_BATCH_SIZE, "Maximum batch size");

  const allocations: Record<string, bigint> = Object.create(null) as Record<string, bigint>;
  if (options.allocations !== undefined) {
    const normalizedAllocations = new Set<string>();
    for (const [address, balance] of Object.entries(options.allocations)) {
      const normalized = normalizeAddress(address);
      assertU256(balance, "Genesis balance");
      if (normalizedAllocations.has(normalized)) {
        throw new TypeError(`Genesis account ${normalized} is specified more than once.`);
      }
      normalizedAllocations.add(normalized);
      allocations[normalized] = balance;
    }
  }
  const localChain = new LocalChain({
    state,
    chainId: options.chainId,
    blockGasLimit: options.blockGasLimit,
    instructionLimit,
    baseSnapshot: options.baseSnapshot,
    feeRecipient: options.feeRecipient,
    allocations,
    dex: options.dex,
  });
  const dexRuntime: DexRuntime | undefined = options.dex === undefined
    ? undefined
    : createDexRuntime(
        new BcosDex(state, options.dex.usdtAddress, options.dex.poolAddress),
      );
  if (Object.keys(allocations).length > 0) {
    const genesis = state.beginTransaction();
    for (const [address, balance] of Object.entries(allocations)) {
      genesis.setBalance(address, balance);
    }
    genesis.commit();
  }
  const enginePayloads = new Map<string, unknown>();
  const engineForkchoice = new Map<string, unknown>();

  return createServer((request, response) => {
    void handleHttpRequest(request, response, {
      gasLimit,
      instructionLimit,
      maxBodyBytes,
      maxBatchSize,
      state,
      baseSnapshot: options.baseSnapshot,
      localChain,
      dexRuntime,
      enginePayloads,
      engineForkchoice,
      engineJwtSecret: options.engineJwtSecret,
      engineJwtAuthorization: request.headers.authorization,
    });
  });
}

interface ResolvedRpcOptions {
  gasLimit: bigint;
  instructionLimit: number;
  maxBodyBytes: number;
  maxBatchSize: number;
  state: StateManager;
  baseSnapshot?: Uint8Array;
  localChain: LocalChain;
  dexRuntime?: DexRuntime;
  enginePayloads: Map<string, unknown>;
  engineForkchoice: Map<string, unknown>;
  engineJwtSecret?: string;
  engineJwtAuthorization?: string;
}

async function handleHttpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: ResolvedRpcOptions,
): Promise<void> {
  if (request.method !== "POST") {
    response.writeHead(405, { Allow: "POST" }).end();
    return;
  }
  if (request.url !== "/") {
    response.writeHead(404).end();
    return;
  }

  let body: string;
  try {
    body = await readRequestBody(request, options.maxBodyBytes);
  } catch (error) {
    if (error instanceof RpcFailure && error.code === -32005) {
      sendHttpError(response, 413, null, error.code, error.message);
      return;
    }

    console.error("Failed to read local RPC request.", error);
    sendHttpError(response, 400, null, -32603, "Internal error");
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    sendHttpError(response, 400, null, -32700, "Parse error");
    return;
  }

  try {
    const result = processJsonRpcPayload(payload, options);
    if (result === undefined) {
      response.writeHead(204).end();
      return;
    }
    sendJson(response, 200, result);
  } catch (error) {
    console.error("Unexpected local RPC failure.", error);
    sendJson(response, 200, errorResponse(null, -32603, "Internal error"));
  }
}

async function readRequestBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let receivedBytes = 0;

  for await (const chunk of request) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    receivedBytes += bytes.length;
    if (receivedBytes > maxBytes) {
      throw new RpcFailure(-32005, "Request body exceeds the configured size limit.");
    }
    chunks.push(bytes);
  }

  return Buffer.concat(chunks).toString("utf8");
}

function processJsonRpcPayload(
  payload: unknown,
  options: ResolvedRpcOptions,
): JsonRpcSuccess | JsonRpcErrorResponse | Array<JsonRpcSuccess | JsonRpcErrorResponse> | undefined {
  if (Array.isArray(payload)) {
    if (payload.length === 0 || payload.length > options.maxBatchSize) {
      return errorResponse(null, -32600, "Invalid Request");
    }
    const responses = payload
      .map((item) => processJsonRpcRequest(item, options))
      .filter((item): item is JsonRpcSuccess | JsonRpcErrorResponse => item !== undefined);
    return responses.length === 0 ? undefined : responses;
  }

  return processJsonRpcRequest(payload, options);
}

function processJsonRpcRequest(
  value: unknown,
  options: ResolvedRpcOptions,
): JsonRpcSuccess | JsonRpcErrorResponse | undefined {
  const hasId = isRecord(value) && Object.prototype.hasOwnProperty.call(value, "id");
  const id = isRecord(value) ? value.id : undefined;
  if (!isRecord(value) || value.jsonrpc !== JSON_RPC_VERSION || typeof value.method !== "string") {
    return errorResponse(isValidId(id) ? id : null, -32600, "Invalid Request");
  }
  if (
    value.params !== undefined &&
    !Array.isArray(value.params) &&
    !isRecord(value.params)
  ) {
    return errorResponse(isValidId(id) ? id : null, -32600, "Invalid Request");
  }
  if (hasId && !isValidId(id)) {
    return errorResponse(null, -32600, "Invalid Request");
  }

  const request: JsonRpcRequest = {
    jsonrpc: JSON_RPC_VERSION,
    method: value.method,
  };
  if (value.params !== undefined) request.params = value.params;
  if (hasId && isValidId(id)) request.id = id;
  if (request.id === undefined) {
    try {
      dispatchMethod(request, options);
    } catch (error) {
      if (!(error instanceof RpcFailure)) {
        console.error("Unexpected local RPC notification failure.", error);
      }
    }
    return undefined;
  }

  try {
    return {
      jsonrpc: JSON_RPC_VERSION,
      id: request.id,
      result: dispatchMethod(request, options),
    };
  } catch (error) {
    if (error instanceof RpcFailure) {
      return errorResponse(request.id, error.code, error.message);
    }
    if (error instanceof LocalTransactionError) {
      return errorResponse(request.id, -32000, error.message);
    }
    if (
      error instanceof OutOfGasError ||
      error instanceof InstructionLimitError ||
      error instanceof CpuDivideError ||
      error instanceof UnsupportedInterruptError ||
      error instanceof UnsupportedOpcodeError
    ) {
      return errorResponse(request.id, -32000, error.message);
    }

    console.error("Unexpected local RPC method failure.", error);
    return errorResponse(request.id, -32603, "Internal error");
  }
}

function dispatchEngineMethod(
  request: JsonRpcRequest,
  options: ResolvedRpcOptions,
): unknown {
  if (request.method === "engine_exchangeCapabilities") {
    return {
      methods: [
        "engine_forkchoiceUpdatedV1",
        "engine_forkchoiceUpdatedV2",
        "engine_forkchoiceUpdatedV3",
        "engine_newPayloadV1",
        "engine_newPayloadV2",
        "engine_newPayloadV3",
        "engine_getPayloadV1",
        "engine_getPayloadV2",
        "engine_getPayloadV3",
      ],
    };
  }
  if (request.method.startsWith("engine_forkchoiceUpdated")) {
    const params = getEngineParams(request.params, 1, 2);
    const state = params[0];
    if (!isRecord(state) || typeof state.headBlockHash !== "string") {
      throw new RpcFailure(-32602, "Invalid forkchoice state.");
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(state.headBlockHash)) {
      throw new RpcFailure(-32602, "headBlockHash must be 32 bytes.");
    }
    if (typeof state.safeBlockHash !== "string" ||
      typeof state.finalizedBlockHash !== "string" ||
      !/^0x[0-9a-fA-F]{64}$/.test(state.safeBlockHash) ||
      !/^0x[0-9a-fA-F]{64}$/.test(state.finalizedBlockHash)) {
      throw new RpcFailure(-32602, "safeBlockHash and finalizedBlockHash must be 32 bytes.");
    }
    const knownHash = (hash: string): boolean =>
      options.enginePayloads.get(hash.toLowerCase()) !== undefined ||
      options.localChain.getBlockByHash(hash) !== null;
    if (!knownHash(state.headBlockHash)) {
      return {
        payloadStatus: { status: "INVALID", latestValidHash: null, validationError: "Unknown head block hash" },
      };
    }
    if (!knownHash(state.safeBlockHash) || !knownHash(state.finalizedBlockHash)) {
      return {
        payloadStatus: { status: "INVALID", latestValidHash: null, validationError: "Unknown safe or finalized block hash" },
      };
    }
    options.engineForkchoice.set(state.headBlockHash.toLowerCase(), state);
    return {
      payloadStatus: { status: "VALID", latestValidHash: state.headBlockHash },
    };
  }
  if (request.method.startsWith("engine_newPayload")) {
    const params = getEngineParams(request.params, 1, 2);
    const payload = params[0];
    if (!isRecord(payload) || typeof payload.blockHash !== "string") {
      throw new RpcFailure(-32602, "Invalid execution payload.");
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(payload.blockHash)) {
      throw new RpcFailure(-32602, "blockHash must be 32 bytes.");
    }
    if (typeof payload.parentHash !== "string" ||
      !/^0x[0-9a-fA-F]{64}$/.test(payload.parentHash)) {
      throw new RpcFailure(-32602, "parentHash must be 32 bytes.");
    }
    if (!Array.isArray(payload.transactions)) {
      throw new RpcFailure(-32602, "transactions must be an array.");
    }
    if (payload.parentHash === "0x" + "0".repeat(64)) {
      if (payload.blockNumber !== "0x0") {
        return { status: "INVALID", latestValidHash: null, validationError: "Zero parent is only valid for genesis payload" };
      }
    } else {
      const parent = options.localChain.getBlockByHash(payload.parentHash);
      if (parent === null && options.enginePayloads.get(payload.parentHash.toLowerCase()) === undefined) {
        return { status: "INVALID", latestValidHash: null, validationError: "Unknown parent hash" };
      }
    }
    const payloadId = `0x${payload.blockHash.slice(2, 18).padEnd(16, "0")}`;
    const payloadWithId = { ...payload, payloadId };
    options.enginePayloads.set(payloadId, payloadWithId);
    options.enginePayloads.set(payload.blockHash.toLowerCase(), payloadWithId);
    return {
      status: "VALID",
      latestValidHash: payload.blockHash,
      validationError: null,
    };
  }
  if (request.method.startsWith("engine_getPayload")) {
    const params = getEngineParams(request.params, 1, 1);
    const payloadId = params[0];
    if (typeof payloadId !== "string") {
      throw new RpcFailure(-32602, "payloadId must be a string.");
    }
    const payload = options.enginePayloads.get(payloadId.toLowerCase());
    if (payload === undefined) {
      return null;
    }
    return payload;
  }
  throw new RpcFailure(-32601, "Method not found");
}

function dispatchMethod(request: JsonRpcRequest, options: ResolvedRpcOptions): unknown {
  if (request.method.startsWith("engine_")) {
    if (
      options.engineJwtSecret !== undefined &&
      (!options.engineJwtAuthorization ||
        !verifyBearerJwt(options.engineJwtAuthorization, options.engineJwtSecret))
    ) {
      throw new RpcFailure(-32001, "Unauthorized Engine API request.");
    }
    return dispatchEngineMethod(request, options);
  }
  if (request.method === "eth_chainId") return toHexQuantity(options.localChain.chainId);
  if (request.method === "net_version") return options.localChain.chainId.toString(10);
  if (request.method === "eth_blockNumber") return toHexQuantity(options.localChain.blockNumber);
  if (request.method === "eth_gasPrice") return toHexQuantity(2_000_000_000n);
  if (request.method === "eth_maxPriorityFeePerGas") return toHexQuantity(1_000_000_000n);
  if (request.method === "eth_feeHistory") return getFeeHistory(request.params, options.localChain);
  if (request.method === "eth_syncing") return false;
  if (request.method === "web3_clientVersion") {
    return "bcos-rpc-node/0.1.0-emulator-subset";
  }
  if (request.method === "bcos_simulateCom") {
    return simulateCom(request.params, options);
  }
  if (request.method === "bcos_getStateRoot") {
    return options.state.getStateRoot();
  }
  if (request.method === "eth_call") {
    return simulateContractCall(request.params, options).returnData;
  }
  if (request.method === "eth_estimateGas") {
    const estimate = simulateContractCall(request.params, options);
    return toHexQuantity(estimate.gasUsed + estimate.intrinsicGas);
  }
  if (request.method === "eth_sendRawTransaction") {
    const [raw] = getExactPositionalParams(request.params, 1);
    return options.localChain.sendRawTransaction(parseHexBytes(raw, "raw transaction"));
  }
  if (request.method === "eth_getTransactionReceipt") {
    const [hash] = getExactPositionalParams(request.params, 1);
    return options.localChain.getReceipt(parseHash(hash));
  }
  if (request.method === "eth_getTransactionByHash") {
    const [hash] = getExactPositionalParams(request.params, 1);
    return options.localChain.getTransaction(parseHash(hash));
  }
  if (request.method === "eth_getBlockByNumber") {
    const [selector, fullTransactions] = getExactPositionalParams(request.params, 2);
    if (typeof fullTransactions !== "boolean") {
      throw new RpcFailure(-32602, "The fullTransactions parameter must be a boolean.");
    }
    const number = parseBlockSelector(selector, options.localChain.blockNumber);
    const block = options.localChain.getBlockByNumber(number);
    return block === null
      ? null
      : {
        ...block,
        transactions: fullTransactions === true
          ? block.transactions.map((hash) => options.localChain.getTransaction(hash))
          : block.transactions,
      };
  }
  if (request.method === "eth_getBlockByHash") {
    const [hash, fullTransactions] = getExactPositionalParams(request.params, 2);
    if (typeof fullTransactions !== "boolean") {
      throw new RpcFailure(-32602, "The fullTransactions parameter must be a boolean.");
    }
    const block = options.localChain.getBlockByHash(parseHash(hash));
    return block === null
      ? null
      : {
        ...block,
        transactions: fullTransactions === true
          ? block.transactions.map((txHash) => options.localChain.getTransaction(txHash))
          : block.transactions,
      };
  }
  if (request.method === "eth_getTransactionByBlockNumberAndIndex") {
    const [selector, index] = getExactPositionalParams(request.params, 2);
    return options.localChain.getTransactionByBlockNumberAndIndex(
      parseBlockSelector(selector, options.localChain.blockNumber),
      parseHexQuantity(index, "transaction index"),
    );
  }
  if (request.method === "eth_getTransactionByBlockHashAndIndex") {
    const [hash, index] = getExactPositionalParams(request.params, 2);
    return options.localChain.getTransactionByBlockHashAndIndex(
      parseHash(hash),
      parseHexQuantity(index, "transaction index"),
    );
  }
  if (request.method === "eth_getBlockTransactionCountByNumber") {
    const [selector] = getExactPositionalParams(request.params, 1);
    const block = options.localChain.getBlockByNumber(
      parseBlockSelector(selector, options.localChain.blockNumber),
    );
    return block === null ? null : toHexQuantity(options.localChain.getBlockTransactionCount(block));
  }
  if (request.method === "eth_getBlockTransactionCountByHash") {
    const [hash] = getExactPositionalParams(request.params, 1);
    const block = options.localChain.getBlockByHash(parseHash(hash));
    return block === null ? null : toHexQuantity(options.localChain.getBlockTransactionCount(block));
  }
  if (request.method === "eth_getLogs") {
    return getLogs(request.params, options.localChain);
  }
  if (request.method === "eth_getBalance") {
    const [address] = getPositionalParams(request.params, 2);
    return toHexQuantity(options.state.getBalance(parseAddress(address)));
  }
  if (request.method === "eth_getTransactionCount") {
    const [address] = getPositionalParams(request.params, 2);
    return toHexQuantity(options.state.getNonce(parseAddress(address)));
  }
  if (request.method === "eth_getCode") {
    const [address] = getPositionalParams(request.params, 2);
    return `0x${Buffer.from(options.state.getCode(parseAddress(address))).toString("hex")}`;
  }
  if (request.method === "eth_getStorageAt") {
    const [address, slot] = getPositionalParams(request.params, 3);
    return options.state.getStorage(parseAddress(address), parseStorageSlot(slot));
  }

  throw new RpcFailure(-32601, "Method not found");
}

function simulateCom(paramsValue: JsonRpcParams | undefined, options: ResolvedRpcOptions): unknown {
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
    ? options.gasLimit
    : parseHexQuantity(params.gasLimit, "gasLimit");
  const instructionLimit = params.instructionLimit === undefined
    ? options.instructionLimit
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

function simulateContractCall(
  paramsValue: JsonRpcParams | undefined,
  options: ResolvedRpcOptions,
): { returnData: string; gasUsed: bigint; intrinsicGas: bigint } {
  if (!Array.isArray(paramsValue) || paramsValue.length < 1 || paramsValue.length > 2) {
    throw new RpcFailure(-32602, "Expected a call object and optional block tag.");
  }
  const callValue = paramsValue[0];
  const blockTag = paramsValue[1] ?? "latest";
  if (!isRecord(callValue)) throw new RpcFailure(-32602, "The call transaction must be an object.");
  if (blockTag !== "latest") throw new RpcFailure(-32602, "Only the latest in-memory state is available.");
  if (callValue.data !== undefined && callValue.input !== undefined) {
    throw new RpcFailure(-32602, "Specify either data or input, not both.");
  }

  const to = parseAddress(callValue.to);
  const from = callValue.from === undefined
    ? "0x0000000000000000000000000000000000000000"
    : parseAddress(callValue.from);
  const calldata = parseHexBytes(callValue.data ?? callValue.input ?? "0x", "data");
  const value = callValue.value === undefined ? 0n : parseHexQuantity(callValue.value, "value");
  const gasLimit = callValue.gas === undefined
    ? options.gasLimit
    : parseHexQuantity(callValue.gas, "gas");
  if (gasLimit > options.gasLimit) {
    throw new RpcFailure(-32602, "gas cannot exceed the configured RPC gas limit.");
  }

  const code = options.state.getCode(to);
  const intrinsicGas = 21_000n + Array.from(calldata).reduce(
    (total, byte) => total + (byte === 0 ? 4n : 16n),
    0n,
  );
  if (code.length === 0) return { returnData: "0x", gasUsed: 0n, intrinsicGas };
  const transaction = options.state.beginTransaction();
  try {
    if (value > 0n) {
      try {
        transaction.transfer(from, to, value);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        throw new RpcFailure(-32000, "Insufficient balance for call value.");
      }
    }

    const gas = new GasMeter(gasLimit);
    const result = executeComInTransaction(transaction, code, gas, {
      baseSnapshot: options.baseSnapshot,
      instructionLimit: options.instructionLimit,
      dex: options.dexRuntime,
      call: {
        calldata,
        contractAddress: to,
        sender: from,
        origin: from,
        value,
        blockNumber: 0n,
        timestamp: 0n,
      },
    });
    return {
      returnData: `0x${Buffer.from(result.returnData ?? new Uint8Array()).toString("hex")}`,
      gasUsed: result.gasUsed,
      intrinsicGas,
    };
  } finally {
    transaction.rollback();
  }
}

function getEngineParams(
  params: JsonRpcParams | undefined,
  minimum: number,
  maximum: number,
): unknown[] {
  if (!Array.isArray(params) || params.length < minimum || params.length > maximum) {
    throw new RpcFailure(-32602, `Expected ${minimum} to ${maximum} Engine API parameters.`);
  }
  return params;
}

function getObjectParams(params: JsonRpcParams | undefined): Record<string, unknown> {
  if (params === undefined) return {};
  if (!isRecord(params)) {
    throw new RpcFailure(-32602, "Expected named object parameters.");
  }
  return params;
}

function getPositionalParams(
  params: JsonRpcParams | undefined,
  expectedLength: number,
): unknown[] {
  if (!Array.isArray(params) || params.length !== expectedLength) {
    throw new RpcFailure(-32602, `Expected exactly ${expectedLength} positional parameters.`);
  }
  if (params[expectedLength - 1] !== "latest") {
    throw new RpcFailure(-32602, "Only the latest in-memory state is available.");
  }
  return params;
}

function getExactPositionalParams(
  params: JsonRpcParams | undefined,
  expectedLength: number,
): unknown[] {
  if (!Array.isArray(params) || params.length !== expectedLength) {
    throw new RpcFailure(-32602, `Expected exactly ${expectedLength} positional parameters.`);
  }
  return params;
}

function parseHash(value: unknown): string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new RpcFailure(-32602, "Hash must be exactly 32 bytes of 0x-prefixed hexadecimal.");
  }
  return value.toLowerCase();
}

function parseBlockSelector(value: unknown, latest: bigint): bigint {
  if (value === "latest" || value === "safe" || value === "finalized") return latest;
  if (value === "earliest") return 0n;
  try {
    return parseHexQuantity(value, "block number");
  } catch {
    throw new RpcFailure(-32602, "Unsupported block selector.");
  }
}

function getLogs(params: JsonRpcParams | undefined, chain: LocalChain): unknown {
  const [filterValue] = getExactPositionalParams(params, 1);
  if (!isRecord(filterValue)) throw new RpcFailure(-32602, "Log filter must be an object.");
  const fromBlock = parseBlockSelector(filterValue.fromBlock ?? "earliest", chain.blockNumber);
  const toBlock = parseBlockSelector(filterValue.toBlock ?? "latest", chain.blockNumber);
  if (fromBlock > toBlock) throw new RpcFailure(-32602, "fromBlock must not exceed toBlock.");

  const addressFilter = filterValue.address === undefined
    ? undefined
    : Array.isArray(filterValue.address)
      ? filterValue.address.map(parseAddress)
      : [parseAddress(filterValue.address)];
  const topicFilters = filterValue.topics;
  if (topicFilters !== undefined && (!Array.isArray(topicFilters) || topicFilters.length > 4)) {
    throw new RpcFailure(-32602, "topics must be an array of at most four entries.");
  }
  const normalizedTopics = (topicFilters ?? []).map((filter) => {
    if (filter === null) return null;
    const values = Array.isArray(filter) ? filter : [filter];
    return values.map(parseHash);
  });

  return chain.getLogs(fromBlock, toBlock).filter((log) => {
    if (addressFilter !== undefined && !addressFilter.includes(log.address)) return false;
    for (let index = 0; index < normalizedTopics.length; index += 1) {
      const filter = normalizedTopics[index];
      if (filter === undefined || filter === null) continue;
      const topic = log.topics[index];
      if (topic === undefined || !filter.includes(topic)) return false;
    }
    return true;
  });
}

function getFeeHistory(paramsValue: JsonRpcParams | undefined, chain: LocalChain): unknown {
  if (!Array.isArray(paramsValue) || paramsValue.length < 2 || paramsValue.length > 3) {
    throw new RpcFailure(-32602, "Expected block count, newest block, and optional reward percentiles.");
  }
  const blockCount = parseHexQuantity(paramsValue[0], "block count");
  if (blockCount < 1n || blockCount > 1024n) {
    throw new RpcFailure(-32602, "block count must be between 0x1 and 0x400.");
  }
  const newestBlock = parseBlockSelector(paramsValue[1], chain.blockNumber);
  if (newestBlock > chain.blockNumber) {
    throw new RpcFailure(-32602, "newest block cannot exceed the latest local block.");
  }

  const hasRewardPercentiles = paramsValue.length === 3;
  const percentiles = hasRewardPercentiles ? paramsValue[2] : undefined;
  if (
    hasRewardPercentiles &&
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

  const oldestBlock = newestBlock >= blockCount ? newestBlock - blockCount + 1n : 0n;
  const baseFeePerGas: string[] = [];
  const gasUsedRatio: number[] = [];
  const reward: string[][] = [];
  for (let blockNumber = oldestBlock; blockNumber <= newestBlock; blockNumber += 1n) {
    const block = chain.getBlockByNumber(blockNumber);
    if (block === null) throw new Error("Local fee history references a missing block.");

    const baseFee = BigInt(block.baseFeePerGas);
    baseFeePerGas.push(toHexQuantity(baseFee));
    gasUsedRatio.push(Number(BigInt(block.gasUsed)) / Number(BigInt(block.gasLimit)));
    if (hasRewardPercentiles) {
      let priorityFee = 0n;
      const transactionHash = block.transactions[0];
      if (transactionHash !== undefined) {
        const transaction = chain.getTransaction(transactionHash);
        if (transaction === null || typeof transaction.gasPrice !== "string") {
          throw new Error("Local fee history references a missing transaction price.");
        }
        const effectiveGasPrice = BigInt(transaction.gasPrice);
        if (effectiveGasPrice > baseFee) priorityFee = effectiveGasPrice - baseFee;
      }
      reward.push((percentiles as number[]).map(() => toHexQuantity(priorityFee)));
    }
  }

  const nextBlock = chain.getBlockByNumber(newestBlock + 1n);
  const lastFee = baseFeePerGas[baseFeePerGas.length - 1]!;
  baseFeePerGas.push(nextBlock?.baseFeePerGas ?? lastFee);
  return {
    oldestBlock: toHexQuantity(oldestBlock),
    baseFeePerGas,
    gasUsedRatio,
    ...(hasRewardPercentiles ? { reward } : {}),
  };
}

function parseAddress(value: unknown): string {
  if (typeof value !== "string") {
    throw new RpcFailure(-32602, "Address must be a 20-byte hex string.");
  }
  try {
    return normalizeAddress(value);
  } catch {
    throw new RpcFailure(-32602, "Address must be a 20-byte 0x-prefixed hex string.");
  }
}

function parseHexBytes(value: unknown, name: string): Uint8Array {
  if (typeof value !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) {
    throw new RpcFailure(-32602, `${name} must be a 0x-prefixed even-length hex string.`);
  }
  return Uint8Array.from(Buffer.from(value.slice(2), "hex"));
}

function parseHexQuantity(value: unknown, name: string): bigint {
  if (typeof value !== "string" || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) {
    throw new RpcFailure(-32602, `${name} must be a canonical 0x-prefixed hex quantity.`);
  }
  return BigInt(value);
}

/**
 * Accepts the storage slot as either a canonical quantity or a 32-byte
 * storage word. Wallets and standard libraries (ethers, viem, web3.py) send
 * the padded word form, so both encodings must work.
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
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RpcFailure(-32602, `${name} must be an integer from 1 to ${maximum}.`);
  }
  return value;
}

function toHexQuantity(value: bigint): string {
  return `0x${value.toString(16)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcId {
  return value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value));
}

function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcErrorResponse {
  return { jsonrpc: JSON_RPC_VERSION, id, error: { code, message } };
}

function sendHttpError(
  response: ServerResponse,
  statusCode: number,
  id: JsonRpcId,
  code: number,
  message: string,
): void {
  sendJson(response, statusCode, errorResponse(id, code, message));
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  response.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(payload));
}

function assertPositiveInteger(value: number, maximum: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RangeError(`${name} must be a positive safe integer no greater than ${maximum}.`);
  }
}

function verifyBearerJwt(authorization: string, secret: string): boolean {
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(authorization);
  if (match === null) return false;
  const token = match[1]!;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const signingInput = `${parts[0]}.${parts[1]}`;
  const header = decodeBase64Url(parts[0]!);
  let headerValue: unknown;
  try {
    headerValue = JSON.parse(header.toString("utf8"));
  } catch {
    return false;
  }
  if (!isRecord(headerValue) || headerValue.alg !== "HS256") return false;

  const expected = createHmac("sha256", secret).update(signingInput).digest();
  let signature: Buffer;
  try {
    signature = decodeBase64Url(parts[2]!);
  } catch {
    return false;
  }
  if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return false;

  const payload = decodeBase64Url(parts[1]!);
  let claims: unknown;
  try {
    claims = JSON.parse(payload.toString("utf8"));
  } catch {
    return false;
  }
  if (!isRecord(claims)) return false;
  if (claims.exp !== undefined &&
    (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp < Math.floor(Date.now() / 1000))) {
    return false;
  }
  return true;
}

function decodeBase64Url(value: string): Buffer {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(normalized.length + ((4 - normalized.length % 4) % 4), "=");
  return Buffer.from(padded, "base64");
}

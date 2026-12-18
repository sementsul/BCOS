import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import {
  DosCpu,
  InstructionLimitError,
  UnsupportedInterruptError,
  UnsupportedOpcodeError,
} from "./cpu.js";
import { GasMeter, OutOfGasError } from "./gas-meter.js";
import { loadComProgram, MAX_COM_PROGRAM_SIZE } from "./dos-program.js";
import { normalizeAddress, StateManager } from "./state.js";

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

  return createServer((request, response) => {
    void handleHttpRequest(request, response, {
      gasLimit,
      instructionLimit,
      maxBodyBytes,
      maxBatchSize,
      state,
    });
  });
}

interface ResolvedRpcOptions {
  gasLimit: bigint;
  instructionLimit: number;
  maxBodyBytes: number;
  maxBatchSize: number;
  state: StateManager;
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
    if (
      error instanceof OutOfGasError ||
      error instanceof InstructionLimitError ||
      error instanceof UnsupportedInterruptError ||
      error instanceof UnsupportedOpcodeError
    ) {
      return errorResponse(request.id, -32000, error.message);
    }

    console.error("Unexpected local RPC method failure.", error);
    return errorResponse(request.id, -32603, "Internal error");
  }
}

function dispatchMethod(request: JsonRpcRequest, options: ResolvedRpcOptions): unknown {
  if (request.method === "web3_clientVersion") {
    return "bcos-rpc-node/0.1.0-emulator-subset";
  }
  if (request.method === "bcos_simulateCom") {
    return simulateCom(request.params, options);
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
    const slotNumber = parseHexQuantity(slot, "storage slot");
    if (slotNumber > ((1n << 256n) - 1n)) {
      throw new RpcFailure(-32602, "storage slot must fit in 32 bytes.");
    }
    const storageKey = `0x${slotNumber.toString(16).padStart(64, "0")}`;
    return options.state.getStorage(parseAddress(address), storageKey);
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

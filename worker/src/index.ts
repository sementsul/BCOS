import {
  DosCpu,
  GasMeter,
  loadComProgram,
  MAX_COM_PROGRAM_SIZE,
  normalizeAddress,
  ZERO_STORAGE_WORD,
} from "bcos-rpc-node";

const JSON_RPC_VERSION = "2.0";
const DEFAULT_GAS_LIMIT = 100_000n;
const DEFAULT_INSTRUCTION_LIMIT = 100_000;
const MAX_INSTRUCTION_LIMIT = 1_000_000;
const MAX_BODY_BYTES = 1_048_576;
const MAX_BATCH_SIZE = 10;
const MAX_U256 = (1n << 256n) - 1n;

interface D1PreparedStatement {
  bind(...values: string[]): D1PreparedStatement;
  first<Row>(): Promise<Row | null>;
}

interface D1Database {
  prepare(query: string): D1PreparedStatement;
}

export interface Env {
  DB: D1Database;
}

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
};

export async function handleRequest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST" } });
  }
  if (new URL(request.url).pathname !== "/") {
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
    return result === undefined
      ? new Response(null, { status: 204 })
      : jsonResponse(200, result);
  } catch (error) {
    console.error("Unexpected Worker RPC failure.", error);
    return jsonResponse(200, errorResponse(null, -32603, "Internal error"));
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
    return { jsonrpc: JSON_RPC_VERSION, id: request.id, result: await dispatch(request, env) };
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

async function dispatch(request: JsonRpcRequest, env: Env): Promise<unknown> {
  if (request.method === "web3_clientVersion") {
    return "bcos-worker-rpc/0.1.0-emulator-subset";
  }
  if (request.method === "bcos_simulateCom") {
    return simulateCom(request.params);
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
    const slotNumber = parseHexQuantity(slot, "storage slot");
    const storageKey = `0x${slotNumber.toString(16).padStart(64, "0")}`;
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

function getPositionalParams(params: JsonRpcParams | undefined, length: number): unknown[] {
  if (!Array.isArray(params) || params.length !== length) {
    throw new RpcFailure(-32602, `Expected exactly ${length} positional parameters.`);
  }
  if (params[length - 1] !== "latest") {
    throw new RpcFailure(-32602, "Only the latest indexed state is available.");
  }
  return params;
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

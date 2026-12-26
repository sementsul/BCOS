import { keccak256 } from "./keccak.js";
import { normalizeAddress, type StateTransaction } from "./state.js";
import {
  u256Add,
  u256Div,
  u256Mul,
  u256MulDiv,
  u256Sqrt,
  u256Sub,
  assertU256,
} from "./u256.js";
import { recoverAddressFromEvmInput } from "./secp256k1.js";
import { GasMeter } from "./gas-meter.js";
import { type CpuRegisters, type InterruptHandler } from "./cpu.js";
import { RealModeMemory } from "./memory.js";

export const INT60_CARRY_FLAG = 0x0001;
export const INT60_CONTEXT_SIZE = 108;
export const INT60_CHAIN_ID = 32902;
const MAX_NESTED_CALL_DEPTH = 16;
const UINT64_MAX = (1n << 64n) - 1n;
export const INT60_GAS = {
  calldata: 15n,
  returnData: 15n,
  storageRead: 100n,
  storageWrite: 200n,
  context: 10n,
  transfer: 300n,
  keccakBase: 30n,
  keccakPerWord: 6n,
  ecrecover: 3_000n,
  crossContract: 700n,
  dex: 2_000n,
  logBase: 375n,
  logTopic: 375n,
  logDataByte: 8n,
  u256: 25n,
} as const;

export interface EvmLog {
  address: string;
  topics: string[];
  data: Uint8Array;
}

export interface NestedContractCall {
  address: string;
  sender: string;
  origin: string;
  value: bigint;
  calldata: Uint8Array;
  blockNumber: bigint;
  timestamp: bigint;
  state: StateTransaction;
  gas: GasMeter;
  depth: number;
  maxCallDepth: number;
  executingContracts?: ReadonlySet<string>;
}

export interface NestedContractResult {
  success: boolean;
  returnData: Uint8Array;
  logs?: readonly EvmLog[];
}

export interface DexRequest {
  op: number;
  args: readonly string[];
  value: bigint;
  sender: string;
}

export interface DexResult {
  ok: boolean;
  result: bigint;
  second: bigint;
  logs: readonly EvmLog[];
}

/**
 * The accounting of the decentralised exchange, reached from a DOS contract.
 * The node owns it, so a contract does not have to keep the balances
 * itself: it asks the runtime and reports the answer.
 */
export interface DexRuntime {
  /**
   * The accounting runs in the transaction of the calling contract, so the
   * block keeps it and rolls it back when the call fails.
   */
  call(request: DexRequest, transaction: StateTransaction): DexResult;
}

export interface Int60ExecutionContext {
  calldata: Uint8Array;
  contractAddress: string;
  sender: string;
  origin: string;
  value: bigint;
  blockNumber: bigint;
  timestamp: bigint;
  state: StateTransaction;
  gas: GasMeter;
  logs: EvmLog[];
  returnData?: Uint8Array;
  callDepth?: number;
  maxCallDepth?: number;
  executingContracts?: ReadonlySet<string>;
  invokeContract?: (request: NestedContractCall) => NestedContractResult;
  dex?: DexRuntime;
}

export function createInt60Handler(context: Int60ExecutionContext): InterruptHandler {
  const contractAddress = normalizeAddress(context.contractAddress);
  const sender = normalizeAddress(context.sender);
  const origin = normalizeAddress(context.origin);
  assertU256(context.value, "Call value");
  if (
    context.blockNumber < 0n ||
    context.blockNumber > UINT64_MAX ||
    context.timestamp < 0n ||
    context.timestamp > UINT64_MAX
  ) {
    throw new RangeError("Block number and timestamp must fit in unsigned 64-bit fields.");
  }
  const maxCallDepth = context.maxCallDepth ?? MAX_NESTED_CALL_DEPTH;
  const callDepth = context.callDepth ?? 0;
  const executingContracts = new Set<string>(context.executingContracts ?? []);
  executingContracts.add(contractAddress);
  if (
    !Number.isSafeInteger(maxCallDepth) ||
    maxCallDepth < 1 ||
    maxCallDepth > 64 ||
    !Number.isSafeInteger(callDepth) ||
    callDepth < 0 ||
    callDepth > maxCallDepth
  ) {
    throw new RangeError("Nested call depth must be within the configured 1–64 limit.");
  }
  return (interruptNumber, registers, memory) => {
    if (interruptNumber !== 0x60) {
      throw new RangeError(`INT 60h handler cannot process interrupt 0x${interruptNumber.toString(16)}.`);
    }

    const functionCode = registers.ax >>> 8;
    switch (functionCode) {
      case 0x01:
        return handleCalldata(context, registers, memory);
      case 0x02:
        return handleReturnData(context, registers, memory);
      case 0x03:
        return handleStorageRead(context, registers, memory);
      case 0x04:
        return handleStorageWrite(context, registers, memory);
      case 0x05:
        return handleContext(context, contractAddress, sender, origin, registers, memory);
      case 0x06:
        return handleTransfer(context, contractAddress, registers, memory);
      case 0x07:
        return handleKeccak(context, registers, memory);
      case 0x08:
        return handleEcrecover(context, registers, memory);
      case 0x09:
        return handleCrossContract(
          context,
          contractAddress,
          origin,
          callDepth,
          maxCallDepth,
          executingContracts,
          registers,
          memory,
        );
      case 0x0a:
        return handleLog(context, contractAddress, registers, memory);
      case 0x0b:
        return handleU256(context, registers, memory);
      case 0x0c:
        context.gas.charge(INT60_GAS.context);
        writeSegmented(memory, registers.es, registers.di, bytesOfWord(32902n));
        succeed(registers);
        return;
      case 0x0d:
        return handleDex(context, registers, memory);
      default:
        fail(registers);
        return;
    }
  };
}

function handleCalldata(
  context: Int60ExecutionContext,
  registers: CpuRegisters,
  memory: RealModeMemory,
): void {
  const maximumLength = registers.cx;
  if (context.calldata.length > maximumLength) {
    fail(registers);
    return;
  }
  context.gas.charge(INT60_GAS.calldata + copyCost(context.calldata.length));
  writeSegmented(memory, registers.ds, registers.dx, context.calldata);
  succeed(registers, context.calldata.length);
}

function handleReturnData(
  context: Int60ExecutionContext,
  registers: CpuRegisters,
  memory: RealModeMemory,
): "halt" | void {
  context.gas.charge(INT60_GAS.returnData + copyCost(registers.cx));
  context.returnData = readSegmented(memory, registers.ds, registers.dx, registers.cx);
  succeed(registers, registers.cx);
  return "halt";
}

function handleStorageRead(
  context: Int60ExecutionContext,
  registers: CpuRegisters,
  memory: RealModeMemory,
): void {
  context.gas.charge(INT60_GAS.storageRead);
  const key = bytesToHex(readSegmented(memory, registers.ds, registers.si, 32));
  const value = hexToBytes(context.state.getStorage(context.contractAddress, key));
  writeSegmented(memory, registers.es, registers.di, value);
  succeed(registers);
}

function handleStorageWrite(
  context: Int60ExecutionContext,
  registers: CpuRegisters,
  memory: RealModeMemory,
): void {
  context.gas.charge(INT60_GAS.storageWrite);
  const key = bytesToHex(readSegmented(memory, registers.ds, registers.si, 32));
  const value = bytesToHex(readSegmented(memory, registers.ds, registers.dx, 32));
  context.state.setStorage(context.contractAddress, key, value);
  succeed(registers);
}

function handleContext(
  context: Int60ExecutionContext,
  contractAddress: string,
  sender: string,
  origin: string,
  registers: CpuRegisters,
  memory: RealModeMemory,
): void {
  context.gas.charge(INT60_GAS.context);
  const data = new Uint8Array(INT60_CONTEXT_SIZE);
  data.set(hexToBytes(sender), 0);
  data.set(hexToBytes(origin), 20);
  writeBigEndian(data.subarray(40, 72), context.value);
  writeBigEndian(data.subarray(72, 80), context.blockNumber);
  writeBigEndian(data.subarray(80, 88), context.timestamp);
  data.set(hexToBytes(contractAddress), 88);
  writeSegmented(memory, registers.es, registers.di, data);
  succeed(registers);
}

function handleTransfer(
  context: Int60ExecutionContext,
  contractAddress: string,
  registers: CpuRegisters,
  memory: RealModeMemory,
): void {
  context.gas.charge(INT60_GAS.transfer);
  const recipient = bytesToAddress(readSegmented(memory, registers.ds, registers.si, 20));
  const amount = readUint256(readSegmented(memory, registers.ds, registers.dx, 32));
  try {
    context.state.transfer(contractAddress, recipient, amount);
    succeed(registers);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    fail(registers);
  }
}

function handleKeccak(
  context: Int60ExecutionContext,
  registers: CpuRegisters,
  memory: RealModeMemory,
): void {
  const input = readSegmented(memory, registers.ds, registers.si, registers.cx);
  context.gas.charge(INT60_GAS.keccakBase + copyCost(input.length) * INT60_GAS.keccakPerWord);
  writeSegmented(memory, registers.es, registers.di, keccak256(input));
  succeed(registers);
}

function handleEcrecover(
  context: Int60ExecutionContext,
  registers: CpuRegisters,
  memory: RealModeMemory,
): void {
  context.gas.charge(INT60_GAS.ecrecover);
  const input = readSegmented(memory, registers.ds, registers.si, 128);
  const address = recoverAddressFromEvmInput(input);
  const output = new Uint8Array(32);
  if (address !== null) output.set(hexToBytes(address), 12);
  writeSegmented(memory, registers.es, registers.di, output);
  succeed(registers);
}

function handleCrossContract(
  context: Int60ExecutionContext,
  contractAddress: string,
  origin: string,
  callDepth: number,
  maxCallDepth: number,
  executingContracts: ReadonlySet<string>,
  registers: CpuRegisters,
  memory: RealModeMemory,
): void {
  if (context.invokeContract === undefined || callDepth >= maxCallDepth) {
    fail(registers);
    return;
  }

  const target = bytesToAddress(readSegmented(memory, registers.ds, registers.si, 20));
  if (executingContracts.has(target)) {
    fail(registers);
    return;
  }
  const value = readUint256(readSegmented(memory, registers.ds, registers.dx, 32));
  const calldata = readSegmented(memory, registers.ds, registers.bx, registers.cx);
  const maximumReturnLength = registers.bp;
  context.gas.charge(INT60_GAS.crossContract + copyCost(calldata.length));

  const nestedState = context.state.beginNestedTransaction();
  let closed = false;
  try {
    try {
      nestedState.transfer(contractAddress, target, value);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      nestedState.rollback();
      closed = true;
      fail(registers);
      return;
    }
    const result = context.invokeContract({
      address: target,
      sender: contractAddress,
      origin,
      value,
      calldata,
      blockNumber: context.blockNumber,
      timestamp: context.timestamp,
      state: nestedState,
      gas: context.gas,
      depth: callDepth + 1,
      maxCallDepth,
      executingContracts,
    });
    if (!result.success || result.returnData.length > maximumReturnLength) {
      nestedState.rollback();
      closed = true;
      fail(registers);
      return;
    }

    closed = true;
    nestedState.commit();
    writeSegmented(memory, registers.es, registers.di, result.returnData);
    context.logs.push(...(result.logs ?? []).map((log) => ({
      ...log,
      topics: [...log.topics],
      data: log.data.slice(),
    })));
    registers.cx = result.returnData.length;
    succeed(registers);
  } finally {
    if (!closed) nestedState.rollback();
  }
}

function handleLog(
  context: Int60ExecutionContext,
  contractAddress: string,
  registers: CpuRegisters,
  memory: RealModeMemory,
): void {
  const topicCount = memory.readSegmentedByte(registers.ds, registers.si);
  if (topicCount > 4) {
    fail(registers);
    return;
  }
  const topics = Array.from({ length: topicCount }, (_, index) =>
    bytesToHex(readSegmented(memory, registers.ds, registers.si + 1 + index * 32, 32)),
  );
  const data = readSegmented(memory, registers.ds, registers.dx, registers.cx);
  context.gas.charge(
    INT60_GAS.logBase +
    BigInt(topicCount) * INT60_GAS.logTopic +
    BigInt(data.length) * INT60_GAS.logDataByte,
  );
  context.logs.push({ address: contractAddress, topics, data });
  succeed(registers);
}

/**
 * Reaches the accounting of the decentralised exchange.
 *
 * The request is read from the caller's memory: the operation, then the
 * words of the arguments. The request is the calldata of the call with
 * its first byte replaced by the operation, so a contract does not have to
 * copy the arguments at all. The answer is written back as a flag and two
 * words. The events of the runtime are added to the events of the contract.
 */
function handleDex(
  context: Int60ExecutionContext,
  registers: CpuRegisters,
  memory: RealModeMemory,
): void {
  if (context.dex === undefined) {
    fail(registers);
    return;
  }
  const request = readSegmented(memory, registers.ds, registers.si, 100);
  const op = request[0]!;
  const word = (index: number): string => {
    const offset = 4 + index * 32;
    return bytesToHex(request.subarray(offset, offset + 32));
  };
  const args = [word(0), word(1), word(2)];
  context.gas.charge(INT60_GAS.dex);
  const result = context.dex.call({
    op,
    args,
    value: context.value,
    sender: context.sender,
  }, context.state);
  for (const log of result.logs) {
    context.logs.push(log);
  }
  const answer = new Uint8Array(65);
  answer[0] = result.ok ? 1 : 0;
  answer.set(bytesOfWord(result.result), 1);
  answer.set(bytesOfWord(result.second), 33);
  writeSegmented(memory, registers.es, registers.di, answer);
  if (!result.ok) {
    // The exchange refused the operation. The call fails as a whole, so
    // that the block keeps no half of it.
    throw new RangeError("The exchange refused the operation.");
  }
  succeed(registers);
}

function handleU256(
  context: Int60ExecutionContext,
  registers: CpuRegisters,
  memory: RealModeMemory,
): void {
  const operation = registers.ax & 0xff;
  const wordCount = operation === 4 ? 1 : operation === 5 ? 3 : 2;
  if (operation > 5) {
    fail(registers);
    return;
  }
  const operands = readSegmented(memory, registers.ds, registers.si, wordCount * 32);
  context.gas.charge(INT60_GAS.u256);
  const first = readUint256(operands.subarray(0, 32));
  let result: bigint;
  try {
    switch (operation) {
      case 0:
        result = u256Add(first, readUint256(operands.subarray(32, 64)));
        break;
      case 1:
        result = u256Sub(first, readUint256(operands.subarray(32, 64)));
        break;
      case 2:
        result = u256Mul(first, readUint256(operands.subarray(32, 64)));
        break;
      case 3:
        result = u256Div(first, readUint256(operands.subarray(32, 64)));
        break;
      case 4:
        result = u256Sqrt(first);
        break;
      case 5:
        result = u256MulDiv(
          first,
          readUint256(operands.subarray(32, 64)),
          readUint256(operands.subarray(64, 96)),
        );
        break;
      default:
        fail(registers);
        return;
    }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    fail(registers);
    return;
  }
  writeSegmented(memory, registers.es, registers.di, uint256ToBytes(result));
  succeed(registers);
}

function readSegmented(
  memory: RealModeMemory,
  segment: number,
  offset: number,
  length: number,
): Uint8Array {
  const result = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    result[index] = memory.readSegmentedByte(segment, (offset + index) & 0xffff);
  }
  return result;
}

function writeSegmented(
  memory: RealModeMemory,
  segment: number,
  offset: number,
  bytes: Uint8Array,
): void {
  for (let index = 0; index < bytes.length; index += 1) {
    memory.writeSegmentedByte(segment, (offset + index) & 0xffff, bytes[index]!);
  }
}

function readUint256(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) value = (value << 8n) | BigInt(byte);
  return value;
}

function bytesOfWord(value: bigint): Uint8Array {
  const output = new Uint8Array(32);
  writeBigEndian(output, value);
  return output;
}

function uint256ToBytes(value: bigint): Uint8Array {
  return bytesOfWord(value);
}

function writeBigEndian(target: Uint8Array, value: bigint): void {
  for (let index = target.length - 1; index >= 0; index -= 1) {
    target[index] = Number(value & 0xffn);
    value >>= 8n;
  }
  if (value !== 0n) throw new RangeError("Value does not fit in the requested big-endian field.");
}

function bytesToAddress(bytes: Uint8Array): string {
  return `0x${bytesToHex(bytes).slice(2)}`;
}

function bytesToHex(bytes: Uint8Array): string {
  let result = "0x";
  for (const byte of bytes) result += byte.toString(16).padStart(2, "0");
  return result;
}

function hexToBytes(value: string): Uint8Array {
  const bytes = new Uint8Array((value.length - 2) / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(2 + index * 2, 4 + index * 2), 16);
  }
  return bytes;
}

function copyCost(length: number): bigint {
  return BigInt(Math.ceil(length / 32));
}

function succeed(registers: CpuRegisters, ax = 0): void {
  registers.ax = ax;
  registers.flags &= ~INT60_CARRY_FLAG;
}

function fail(registers: CpuRegisters): void {
  registers.ax = 1;
  registers.flags |= INT60_CARRY_FLAG;
}

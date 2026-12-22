import {
  CpuDivideError,
  DosCpu,
  InstructionLimitError,
  type CpuRegisters,
  UnsupportedInterruptError,
  UnsupportedOpcodeError,
} from "./cpu.js";
import { GasMeter, OutOfGasError } from "./gas-meter.js";
import { loadComProgram } from "./dos-program.js";
import {
  createInt60Handler,
  type DexRuntime,
  type EvmLog,
  type Int60ExecutionContext,
  type NestedContractCall,
  type NestedContractResult,
} from "./int60.js";
import { RealModeMemory } from "./memory.js";
import { StateManager, type StateTransaction } from "./state.js";

const DEFAULT_GAS_LIMIT = 100_000n;
const DEFAULT_INSTRUCTION_LIMIT = 100_000;
const MAX_INSTRUCTION_LIMIT = 1_000_000;

export interface DosNodeOptions {
  baseSnapshot?: Uint8Array;
  gasLimit?: bigint;
  instructionLimit?: number;
  state?: StateManager;
}

export interface SimulateComOptions {
  commandTail?: Uint8Array;
  gasLimit?: bigint;
  instructionLimit?: number;
  call?: ComCallContext;
  /**
   * The accounting of the decentralised exchange, which a DOS contract
   * reaches through the system call 0Dh.
   */
  dex?: DexRuntime;
}

export interface ComCallContext {
  calldata?: Uint8Array;
  contractAddress: string;
  sender: string;
  origin: string;
  value?: bigint;
  blockNumber?: bigint;
  timestamp?: bigint;
  callDepth?: number;
  maxCallDepth?: number;
  executingContracts?: ReadonlySet<string>;
  invokeContract?: (request: NestedContractCall) => NestedContractResult;
}

export interface ComSimulationResult {
  halted: boolean;
  instructionCount: number;
  gasUsed: bigint;
  registers: CpuRegisters;
  returnData?: Uint8Array;
  logs?: readonly EvmLog[];
}

export class DosNode {
  readonly state: StateManager;
  private readonly baseSnapshot: Uint8Array | undefined;
  private readonly gasLimit: bigint;
  private readonly instructionLimit: number;

  constructor(options: DosNodeOptions = {}) {
    this.gasLimit = options.gasLimit ?? DEFAULT_GAS_LIMIT;
    this.instructionLimit = options.instructionLimit ?? DEFAULT_INSTRUCTION_LIMIT;
    this.state = options.state ?? new StateManager();
    this.baseSnapshot = options.baseSnapshot === undefined
      ? undefined
      : new RealModeMemory(options.baseSnapshot).snapshot();

    if (this.gasLimit < 0n) throw new RangeError("Gas limit cannot be negative.");
    assertInstructionLimit(this.instructionLimit);
  }

  simulateCom(code: Uint8Array, options: SimulateComOptions = {}): ComSimulationResult {
    if (!(code instanceof Uint8Array)) throw new TypeError("COM code must be a Uint8Array.");
    const gasLimit = options.gasLimit ?? this.gasLimit;
    const instructionLimit = options.instructionLimit ?? this.instructionLimit;
    if (gasLimit < 0n) throw new RangeError("Gas limit cannot be negative.");
    assertInstructionLimit(instructionLimit);

    const gas = new GasMeter(gasLimit);
    const transaction = this.state.beginTransaction();
    try {
      return executeComInTransaction(transaction, code, gas, {
        ...options,
        instructionLimit,
        baseSnapshot: this.baseSnapshot,
      });
    } finally {
      transaction.rollback();
    }
  }
}

export interface ExecuteComOptions extends SimulateComOptions {
  baseSnapshot?: Uint8Array;
}

export function executeComInTransaction(
  transaction: StateTransaction,
  code: Uint8Array,
  gas: GasMeter,
  options: ExecuteComOptions = {},
): ComSimulationResult {
  const startingGas = gas.used;
  const loaded = loadComProgram(code, {
    baseSnapshot: options.baseSnapshot,
    commandTail: options.commandTail,
  });
  const call = options.call;
  const execution: Int60ExecutionContext | undefined = call === undefined ? undefined : {
    calldata: call.calldata?.slice() ?? new Uint8Array(),
    contractAddress: call.contractAddress,
    sender: call.sender,
    origin: call.origin,
    value: call.value ?? 0n,
    blockNumber: call.blockNumber ?? 0n,
    timestamp: call.timestamp ?? 0n,
    state: transaction,
    gas,
    logs: [],
    maxCallDepth: call.maxCallDepth,
    callDepth: call.callDepth,
    executingContracts: call.executingContracts,
    dex: options.dex,
    invokeContract: call.invokeContract ?? ((request) => {
      const nestedCode = request.state.getCode(request.address);
      if (nestedCode.length === 0) return { success: false, returnData: new Uint8Array() };
      try {
        const nested = executeComInTransaction(request.state, nestedCode, request.gas, {
          instructionLimit: options.instructionLimit,
          baseSnapshot: options.baseSnapshot,
          dex: options.dex,
          call: {
            calldata: request.calldata,
            contractAddress: request.address,
            sender: request.sender,
            origin: request.origin,
            value: request.value,
            blockNumber: request.blockNumber,
            timestamp: request.timestamp,
            callDepth: request.depth,
            maxCallDepth: request.maxCallDepth,
            executingContracts: request.executingContracts,
          },
        });
        return {
          success: true,
          returnData: nested.returnData ?? new Uint8Array(),
          logs: nested.logs,
        };
      } catch (error) {
        if (isVmExecutionFailure(error)) {
          return { success: false, returnData: new Uint8Array() };
        }
        throw error;
      }
    }),
  };
  const cpu = new DosCpu(loaded.memory, gas, {
    registers: loaded.registers,
    interruptHandler: execution === undefined ? undefined : createInt60Handler(execution),
  });
  const instructionCount = cpu.run(options.instructionLimit ?? DEFAULT_INSTRUCTION_LIMIT);
  return {
    halted: cpu.halted,
    instructionCount,
    gasUsed: gas.used - startingGas,
    registers: { ...cpu.registers },
    ...(execution === undefined ? {} : {
      returnData: execution.returnData?.slice() ?? new Uint8Array(),
      logs: execution.logs.map((log) => ({ ...log, topics: [...log.topics], data: log.data.slice() })),
    }),
  };
}

export function createDosNode(options: DosNodeOptions = {}): DosNode {
  return new DosNode(options);
}

function isVmExecutionFailure(error: unknown): boolean {
  return error instanceof OutOfGasError ||
    error instanceof InstructionLimitError ||
    error instanceof CpuDivideError ||
    error instanceof UnsupportedInterruptError ||
    error instanceof UnsupportedOpcodeError ||
    error instanceof RangeError;
}

function assertInstructionLimit(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_INSTRUCTION_LIMIT) {
    throw new RangeError(`Instruction limit must be an integer from 1 to ${MAX_INSTRUCTION_LIMIT}.`);
  }
}

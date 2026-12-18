import { DosCpu, type CpuRegisters } from "./cpu.js";
import { GasMeter } from "./gas-meter.js";
import { loadComProgram } from "./dos-program.js";
import { StateManager } from "./state.js";

const DEFAULT_GAS_LIMIT = 100_000n;
const DEFAULT_INSTRUCTION_LIMIT = 100_000;
const MAX_INSTRUCTION_LIMIT = 1_000_000;

export interface DosNodeOptions {
  gasLimit?: bigint;
  instructionLimit?: number;
  state?: StateManager;
}

export interface SimulateComOptions {
  commandTail?: Uint8Array;
  gasLimit?: bigint;
  instructionLimit?: number;
}

export interface ComSimulationResult {
  halted: boolean;
  instructionCount: number;
  gasUsed: bigint;
  registers: CpuRegisters;
}

export class DosNode {
  readonly state: StateManager;
  private readonly gasLimit: bigint;
  private readonly instructionLimit: number;

  constructor(options: DosNodeOptions = {}) {
    this.gasLimit = options.gasLimit ?? DEFAULT_GAS_LIMIT;
    this.instructionLimit = options.instructionLimit ?? DEFAULT_INSTRUCTION_LIMIT;
    this.state = options.state ?? new StateManager();

    if (this.gasLimit < 0n) throw new RangeError("Gas limit cannot be negative.");
    assertInstructionLimit(this.instructionLimit);
  }

  simulateCom(code: Uint8Array, options: SimulateComOptions = {}): ComSimulationResult {
    if (!(code instanceof Uint8Array)) throw new TypeError("COM code must be a Uint8Array.");
    const gasLimit = options.gasLimit ?? this.gasLimit;
    const instructionLimit = options.instructionLimit ?? this.instructionLimit;
    if (gasLimit < 0n) throw new RangeError("Gas limit cannot be negative.");
    assertInstructionLimit(instructionLimit);

    const loaded = loadComProgram(code, { commandTail: options.commandTail });
    const gas = new GasMeter(gasLimit);
    const cpu = new DosCpu(loaded.memory, gas, { registers: loaded.registers });
    const instructionCount = cpu.run(instructionLimit);
    return {
      halted: cpu.halted,
      instructionCount,
      gasUsed: gas.used,
      registers: { ...cpu.registers },
    };
  }
}

export function createDosNode(options: DosNodeOptions = {}): DosNode {
  return new DosNode(options);
}

function assertInstructionLimit(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_INSTRUCTION_LIMIT) {
    throw new RangeError(`Instruction limit must be an integer from 1 to ${MAX_INSTRUCTION_LIMIT}.`);
  }
}

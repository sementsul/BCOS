import { GasMeter } from "./gas-meter.js";
import { RealModeMemory, toPhysicalAddress } from "./memory.js";

export const INSTRUCTION_GAS_COST = 1n;
export const INTERRUPT_GAS_COST = 5n;

const MOV_IMMEDIATE_BASE = 0xb8;
const MOV_IMMEDIATE_LAST = 0xbf;
const GENERAL_REGISTERS = ["ax", "cx", "dx", "bx", "sp", "bp", "si", "di"] as const;

export type GeneralRegister = (typeof GENERAL_REGISTERS)[number];

export interface CpuRegisters {
  ax: number;
  bx: number;
  cx: number;
  dx: number;
  si: number;
  di: number;
  bp: number;
  sp: number;
  cs: number;
  ds: number;
  es: number;
  ss: number;
  ip: number;
}

export type InterruptHandler = (
  interruptNumber: number,
  registers: CpuRegisters,
  memory: RealModeMemory,
) => void;

export class UnsupportedOpcodeError extends Error {
  readonly opcode: number;
  readonly address: number;

  constructor(opcode: number, address: number) {
    super(`Unsupported x86 opcode 0x${opcode.toString(16).padStart(2, "0")} at 0x${address.toString(16)}.`);
    this.name = "UnsupportedOpcodeError";
    this.opcode = opcode;
    this.address = address;
  }
}

export class UnsupportedInterruptError extends Error {
  readonly interruptNumber: number;

  constructor(interruptNumber: number) {
    super(`No handler is registered for interrupt 0x${interruptNumber.toString(16).padStart(2, "0")}.`);
    this.name = "UnsupportedInterruptError";
    this.interruptNumber = interruptNumber;
  }
}

export class InstructionLimitError extends Error {
  readonly instructionLimit: number;

  constructor(instructionLimit: number) {
    super(`Execution exceeded the instruction limit of ${instructionLimit}.`);
    this.name = "InstructionLimitError";
    this.instructionLimit = instructionLimit;
  }
}

export function createCpuRegisters(initial: Partial<CpuRegisters> = {}): CpuRegisters {
  const registers: CpuRegisters = {
    ax: 0,
    bx: 0,
    cx: 0,
    dx: 0,
    si: 0,
    di: 0,
    bp: 0,
    sp: 0,
    cs: 0,
    ds: 0,
    es: 0,
    ss: 0,
    ip: 0,
    ...initial,
  };

  for (const [name, value] of Object.entries(registers)) {
    if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
      throw new RangeError(`${name} must be an integer from 0 to 65535.`);
    }
  }

  return registers;
}

export class DosCpu {
  readonly registers: CpuRegisters;
  private stopped = false;

  constructor(
    private readonly memory: RealModeMemory,
    private readonly gas: GasMeter,
    options: {
      registers?: Partial<CpuRegisters>;
      interruptHandler?: InterruptHandler;
    } = {},
  ) {
    this.registers = createCpuRegisters(options.registers);
    this.interruptHandler = options.interruptHandler;
  }

  private readonly interruptHandler?: InterruptHandler;

  get halted(): boolean {
    return this.stopped;
  }

  step(): boolean {
    if (this.stopped) {
      return false;
    }

    this.gas.charge(INSTRUCTION_GAS_COST);
    const instructionAddress = toPhysicalAddress(this.registers.cs, this.registers.ip);
    const opcode = this.fetchByte();

    if (opcode === 0x90) {
      return true;
    }

    if (opcode >= MOV_IMMEDIATE_BASE && opcode <= MOV_IMMEDIATE_LAST) {
      const register = GENERAL_REGISTERS[opcode - MOV_IMMEDIATE_BASE]!;
      this.registers[register] = this.fetchWord();
      return true;
    }

    if (opcode === 0xcd) {
      const interruptNumber = this.fetchByte();
      this.gas.charge(INTERRUPT_GAS_COST);
      if (this.interruptHandler === undefined) {
        throw new UnsupportedInterruptError(interruptNumber);
      }

      this.interruptHandler(interruptNumber, this.registers, this.memory);
      return true;
    }

    if (opcode === 0xf4) {
      this.stopped = true;
      return true;
    }

    throw new UnsupportedOpcodeError(opcode, instructionAddress);
  }

  run(instructionLimit = 1_000_000): number {
    if (!Number.isSafeInteger(instructionLimit) || instructionLimit < 1) {
      throw new RangeError("Instruction limit must be a positive safe integer.");
    }

    let executed = 0;
    while (!this.stopped) {
      if (executed >= instructionLimit) {
        throw new InstructionLimitError(instructionLimit);
      }

      this.step();
      executed += 1;
    }

    return executed;
  }

  private fetchByte(): number {
    const value = this.memory.readSegmentedByte(this.registers.cs, this.registers.ip);
    this.registers.ip = (this.registers.ip + 1) & 0xffff;
    return value;
  }

  private fetchWord(): number {
    const low = this.fetchByte();
    const high = this.fetchByte();
    return low | (high << 8);
  }
}

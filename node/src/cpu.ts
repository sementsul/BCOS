import { GasMeter } from "./gas-meter.js";
import { RealModeMemory, toPhysicalAddress } from "./memory.js";

export const INSTRUCTION_GAS_COST = 1n;
export const INTERRUPT_GAS_COST = 5n;

const MOV_IMMEDIATE_BASE = 0xb8;
const MOV_IMMEDIATE_LAST = 0xbf;
const GENERAL_REGISTERS = ["ax", "cx", "dx", "bx", "sp", "bp", "si", "di"] as const;
const SEGMENT_REGISTERS = ["es", "cs", "ss", "ds"] as const;
const FLAG_CF = 0x0001;
const FLAG_PF = 0x0004;
const FLAG_AF = 0x0010;
const FLAG_ZF = 0x0040;
const FLAG_SF = 0x0080;
const FLAG_DF = 0x0400;
const FLAG_OF = 0x0800;
const FLAG_IF = 0x0200;
const WORD_MASK = 0xffff;

type OperandWidth = 8 | 16;

interface Operand {
  registerIndex?: number;
  segment?: number;
  offset?: number;
}

interface ModRm {
  mode: number;
  register: number;
  operand: Operand;
}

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
  flags: number;
}

export type InterruptHandler = (
  interruptNumber: number,
  registers: CpuRegisters,
  memory: RealModeMemory,
) => void | "halt";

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

export class CpuDivideError extends Error {
  constructor() {
    super("8086 divide error: divisor is zero or quotient does not fit.");
    this.name = "CpuDivideError";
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
    flags: 0x0202,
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
  private repeatPrefix: "rep" | "repe" | "repne" | undefined;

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
  private segmentOverride: number | undefined;

  get halted(): boolean {
    return this.stopped;
  }

  step(): boolean {
    if (this.stopped) {
      return false;
    }

    this.gas.charge(INSTRUCTION_GAS_COST);
    const instructionStartIp = this.registers.ip;
    const instructionAddress = toPhysicalAddress(this.registers.cs, this.registers.ip);
    this.segmentOverride = undefined;
    this.repeatPrefix = undefined;
    let opcode = this.fetchByte();
    let prefixCount = 0;
    while (this.readPrefix(opcode)) {
      prefixCount += 1;
      if (prefixCount > 14) this.unsupported(opcode, instructionAddress);
      opcode = this.fetchByte();
    }

    if (opcode === 0x90) {
      return true;
    }

    if (this.executeStringInstruction(opcode, instructionStartIp)) {
      return true;
    }

    if (opcode >= 0xb0 && opcode <= 0xb7) {
      this.setByteRegister(opcode - 0xb0, this.fetchByte());
      return true;
    }

    if (opcode >= MOV_IMMEDIATE_BASE && opcode <= MOV_IMMEDIATE_LAST) {
      const register = GENERAL_REGISTERS[opcode - MOV_IMMEDIATE_BASE]!;
      this.registers[register] = this.fetchWord();
      return true;
    }

    if (opcode >= 0x40 && opcode <= 0x47) {
      const register = GENERAL_REGISTERS[opcode - 0x40]!;
      const carry = this.registers.flags & FLAG_CF;
      this.registers[register] = this.executeAlu(0, this.registers[register], 1, 16);
      this.registers.flags = (this.registers.flags & ~FLAG_CF) | carry;
      return true;
    }

    if (opcode >= 0x48 && opcode <= 0x4f) {
      const register = GENERAL_REGISTERS[opcode - 0x48]!;
      const carry = this.registers.flags & FLAG_CF;
      this.registers[register] = this.executeAlu(5, this.registers[register], 1, 16);
      this.registers.flags = (this.registers.flags & ~FLAG_CF) | carry;
      return true;
    }

    if (opcode >= 0x50 && opcode <= 0x57) {
      this.pushWord(this.registers[GENERAL_REGISTERS[opcode - 0x50]!]);
      return true;
    }

    if (opcode >= 0x58 && opcode <= 0x5f) {
      this.registers[GENERAL_REGISTERS[opcode - 0x58]!] = this.popWord();
      return true;
    }

    if (opcode === 0x06 || opcode === 0x0e || opcode === 0x16 || opcode === 0x1e) {
      const segmentIndex = opcode === 0x06 ? 0 : opcode === 0x0e ? 1 : opcode === 0x16 ? 2 : 3;
      this.pushWord(this.getSegmentRegister(segmentIndex));
      return true;
    }

    if (opcode === 0x07 || opcode === 0x0f || opcode === 0x17 || opcode === 0x1f) {
      const segmentIndex = opcode === 0x07 ? 0 : opcode === 0x0f ? 1 : opcode === 0x17 ? 2 : 3;
      this.setSegmentRegister(segmentIndex, this.popWord());
      return true;
    }

    if (opcode >= 0x70 && opcode <= 0x7f) {
      const displacement = this.fetchSignedByte();
      if (this.condition(opcode & 0x0f)) {
        this.registers.ip = (this.registers.ip + displacement) & WORD_MASK;
      }
      return true;
    }

    if (opcode >= 0x00 && opcode <= 0x3d && this.executeArithmeticOpcode(opcode)) {
      return true;
    }

    if (opcode === 0x80 || opcode === 0x81 || opcode === 0x83) {
      const width: OperandWidth = opcode === 0x80 ? 8 : 16;
      const modRm = this.decodeModRm();
      const immediate = opcode === 0x80
        ? this.fetchByte()
        : opcode === 0x83
          ? this.fetchSignedByte()
          : this.fetchWord();
      const left = this.readOperand(modRm.operand, width);
      const result = this.executeAlu(modRm.register, left, immediate, width);
      if (modRm.register !== 7) this.writeOperand(modRm.operand, width, result);
      return true;
    }

    if (opcode >= 0xd0 && opcode <= 0xd3) {
      const width: OperandWidth = (opcode & 1) === 0 ? 8 : 16;
      const count = opcode < 0xd2 ? 1 : this.registers.cx & 0xff;
      const modRm = this.decodeModRm();
      const result = this.executeShift(
        modRm.register,
        this.readOperand(modRm.operand, width),
        count,
        width,
      );
      if (count > 0) this.writeOperand(modRm.operand, width, result);
      return true;
    }

    if (opcode === 0x84 || opcode === 0x85) {
      const width: OperandWidth = opcode === 0x84 ? 8 : 16;
      const modRm = this.decodeModRm();
      const result = this.readOperand(modRm.operand, width) &
        this.readRegister(modRm.register, width);
      this.setLogicFlags(result, width);
      return true;
    }

    if (opcode >= 0x88 && opcode <= 0x8b) {
      const width: OperandWidth = (opcode & 1) === 0 ? 8 : 16;
      const modRm = this.decodeModRm();
      if ((opcode & 2) === 0) {
        this.writeOperand(modRm.operand, width, this.readRegister(modRm.register, width));
      } else {
        this.writeRegister(modRm.register, width, this.readOperand(modRm.operand, width));
      }
      return true;
    }

    if (opcode === 0x8c || opcode === 0x8e) {
      const modRm = this.decodeModRm();
      if (modRm.register > 3 || (opcode === 0x8e && modRm.register === 1)) {
        this.unsupported(opcode, instructionAddress);
      }
      if (opcode === 0x8c) {
        this.writeOperand(modRm.operand, 16, this.getSegmentRegister(modRm.register));
      } else {
        this.setSegmentRegister(modRm.register, this.readOperand(modRm.operand, 16));
      }
      return true;
    }

    if (opcode === 0x8d) {
      const modRm = this.decodeModRm();
      if (modRm.mode === 3 || modRm.operand.offset === undefined) {
        this.unsupported(opcode, instructionAddress);
      }
      this.registers[GENERAL_REGISTERS[modRm.register]!] = modRm.operand.offset;
      return true;
    }

    if (opcode === 0xc4 || opcode === 0xc5) {
      const modRm = this.decodeModRm();
      if (modRm.mode === 3 || modRm.operand.offset === undefined) {
        this.unsupported(opcode, instructionAddress);
      }
      const segment = modRm.operand.segment!;
      const offset = modRm.operand.offset!;
      this.registers[GENERAL_REGISTERS[modRm.register]!] = this.readSegmentedWord(segment, offset);
      const segmentValue = this.readSegmentedWord(segment, (offset + 2) & WORD_MASK);
      this.registers[opcode === 0xc4 ? "es" : "ds"] = segmentValue;
      return true;
    }

    if (opcode === 0x86 || opcode === 0x87) {
      const width: OperandWidth = opcode === 0x86 ? 8 : 16;
      const modRm = this.decodeModRm();
      const left = this.readOperand(modRm.operand, width);
      const right = this.readRegister(modRm.register, width);
      this.writeOperand(modRm.operand, width, right);
      this.writeRegister(modRm.register, width, left);
      return true;
    }

    if (opcode === 0xc6 || opcode === 0xc7) {
      const width: OperandWidth = opcode === 0xc6 ? 8 : 16;
      const modRm = this.decodeModRm();
      if (modRm.register !== 0) this.unsupported(opcode, instructionAddress);
      this.writeOperand(modRm.operand, width, width === 8 ? this.fetchByte() : this.fetchWord());
      return true;
    }

    if (opcode === 0xf6 || opcode === 0xf7) {
      const width: OperandWidth = opcode === 0xf6 ? 8 : 16;
      const modRm = this.decodeModRm();
      const operand = this.readOperand(modRm.operand, width);
      if (modRm.register === 0) {
        const immediate = width === 8 ? this.fetchByte() : this.fetchWord();
        this.setLogicFlags(operand & immediate, width);
      } else if (modRm.register === 2) {
        this.writeOperand(modRm.operand, width, ~operand);
      } else if (modRm.register === 3) {
        this.writeOperand(modRm.operand, width, this.setArithmeticFlags(0, operand, 0, width, true));
      } else if (modRm.register >= 4) {
        this.executeMultiplyDivide(modRm.register, operand, width);
      } else {
        this.unsupported(opcode, instructionAddress);
      }
      return true;
    }

    if (opcode >= 0xa0 && opcode <= 0xa3) {
      const width: OperandWidth = (opcode & 1) === 0 ? 8 : 16;
      const offset = this.fetchWord();
      const operand = { segment: this.segmentOverride ?? this.registers.ds, offset };
      if ((opcode & 2) === 0) {
        this.writeRegister(0, width, this.readOperand(operand, width));
      } else {
        this.writeOperand(operand, width, this.readRegister(0, width));
      }
      return true;
    }

    if (opcode >= 0x91 && opcode <= 0x97) {
      const index = opcode - 0x90;
      const value = this.registers.ax;
      this.registers.ax = this.registers[GENERAL_REGISTERS[index]!]!;
      this.registers[GENERAL_REGISTERS[index]!] = value;
      return true;
    }

    if (opcode === 0xa8 || opcode === 0xa9) {
      const width: OperandWidth = opcode === 0xa8 ? 8 : 16;
      const immediate = width === 8 ? this.fetchByte() : this.fetchWord();
      this.setLogicFlags(this.readRegister(0, width) & immediate, width);
      return true;
    }

    if (opcode === 0x27 || opcode === 0x2f) {
      this.executeDecimalAdjust(opcode === 0x2f);
      return true;
    }

    if (opcode === 0x37 || opcode === 0x3f) {
      this.executeAsciiAdjust(opcode === 0x3f);
      return true;
    }

    if (opcode === 0xd4 || opcode === 0xd5) {
      const base = this.fetchByte();
      if (base === 0) throw new CpuDivideError();
      if (opcode === 0xd4) {
        const al = this.getByteRegister(0);
        this.setByteRegister(4, Math.floor(al / base));
        this.setByteRegister(0, al % base);
      } else {
        const result = ((this.getByteRegister(4) * base) + this.getByteRegister(0)) & 0xff;
        this.setByteRegister(0, result);
        this.setByteRegister(4, 0);
      }
      this.setSZPFlags(this.getByteRegister(0), 8);
      return true;
    }

    if (opcode === 0x9c) {
      this.pushWord(this.registers.flags);
      return true;
    }

    if (opcode === 0x9d) {
      this.registers.flags = (this.popWord() | 0x0002) & WORD_MASK;
      return true;
    }

    if (opcode === 0x98) {
      this.registers.ax = (this.registers.ax & 0x00ff) |
        ((this.registers.ax & 0x0080) !== 0 ? 0xff00 : 0);
      return true;
    }

    if (opcode === 0x99) {
      this.registers.dx = (this.registers.ax & 0x8000) !== 0 ? WORD_MASK : 0;
      return true;
    }

    if (opcode === 0x9e) {
      const flags = this.getByteRegister(4);
      this.registers.flags = (this.registers.flags & ~(FLAG_CF | FLAG_PF | FLAG_AF | FLAG_ZF | FLAG_SF)) |
        (flags & (FLAG_CF | FLAG_PF | FLAG_AF | FLAG_ZF | FLAG_SF)) |
        0x0002;
      return true;
    }

    if (opcode === 0x9f) {
      this.setByteRegister(4, (this.registers.flags & 0xd5) | 0x02);
      return true;
    }

    if (opcode === 0x9a || opcode === 0xea) {
      const offset = this.fetchWord();
      const segment = this.fetchWord();
      if (opcode === 0x9a) {
        this.pushWord(this.registers.cs);
        this.pushWord(this.registers.ip);
      }
      this.registers.cs = segment;
      this.registers.ip = offset;
      return true;
    }

    if (opcode === 0xf8) {
      this.registers.flags &= ~FLAG_CF;
      return true;
    }

    if (opcode === 0xf9) {
      this.registers.flags |= FLAG_CF;
      return true;
    }

    if (opcode === 0xf5) {
      this.registers.flags ^= FLAG_CF;
      return true;
    }

    if (opcode === 0xfc) {
      this.registers.flags &= ~FLAG_DF;
      return true;
    }

    if (opcode === 0xfd) {
      this.registers.flags |= FLAG_DF;
      return true;
    }

    if (opcode === 0xfa) {
      this.registers.flags &= ~FLAG_IF;
      return true;
    }

    if (opcode === 0xfb) {
      this.registers.flags |= FLAG_IF;
      return true;
    }

    if (opcode === 0xe8) {
      const displacement = this.fetchSignedWord();
      this.pushWord(this.registers.ip);
      this.registers.ip = (this.registers.ip + displacement) & WORD_MASK;
      return true;
    }

    if (opcode === 0xe9 || opcode === 0xeb) {
      const displacement = opcode === 0xe9 ? this.fetchSignedWord() : this.fetchSignedByte();
      this.registers.ip = (this.registers.ip + displacement) & WORD_MASK;
      return true;
    }

    if (opcode === 0xc3 || opcode === 0xc2) {
      const adjustment = opcode === 0xc2 ? this.fetchWord() : 0;
      this.registers.ip = this.popWord();
      this.registers.sp = (this.registers.sp + adjustment) & WORD_MASK;
      return true;
    }

    if (opcode === 0xcb || opcode === 0xca) {
      const adjustment = opcode === 0xca ? this.fetchWord() : 0;
      this.registers.ip = this.popWord();
      this.registers.cs = this.popWord();
      this.registers.sp = (this.registers.sp + adjustment) & WORD_MASK;
      return true;
    }

    if (opcode === 0x9b) {
      return true;
    }

    if (opcode === 0xd7) {
      const offset = (this.registers.bx + this.getByteRegister(0)) & WORD_MASK;
      this.setByteRegister(0, this.memory.readSegmentedByte(
        this.segmentOverride ?? this.registers.ds,
        offset,
      ));
      return true;
    }

    if (opcode === 0xff) {
      const modRm = this.decodeModRm();
      const operand = this.readOperand(modRm.operand, 16);
      switch (modRm.register) {
        case 0:
        case 1: {
          const carry = this.registers.flags & FLAG_CF;
          const result = this.executeAlu(modRm.register === 0 ? 0 : 5, operand, 1, 16);
          this.registers.flags = (this.registers.flags & ~FLAG_CF) | carry;
          this.writeOperand(modRm.operand, 16, result);
          break;
        }
        case 2:
          this.pushWord(this.registers.ip);
          this.registers.ip = operand;
          break;
        case 3:
        case 5: {
          if (modRm.mode === 3 || modRm.operand.offset === undefined) {
            this.unsupported(opcode, instructionAddress);
          }
          const segment = modRm.operand.segment!;
          const offset = modRm.operand.offset!;
          const targetSegment = this.readSegmentedWord(segment, (offset + 2) & WORD_MASK);
          if (modRm.register === 3) {
            this.pushWord(this.registers.cs);
            this.pushWord(this.registers.ip);
          }
          this.registers.ip = operand;
          this.registers.cs = targetSegment;
          break;
        }
        case 4:
          this.registers.ip = operand;
          break;
        case 6:
          this.pushWord(operand);
          break;
        default:
          this.unsupported(opcode, instructionAddress);
      }
      return true;
    }

    if (opcode === 0xe0 || opcode === 0xe1 || opcode === 0xe2 || opcode === 0xe3) {
      const displacement = this.fetchSignedByte();
      if (opcode === 0xe3) {
        if (this.registers.cx === 0) this.registers.ip = (this.registers.ip + displacement) & WORD_MASK;
      } else {
        this.registers.cx = (this.registers.cx - 1) & WORD_MASK;
        const zero = (this.registers.flags & FLAG_ZF) !== 0;
        if (
          this.registers.cx !== 0 &&
          (opcode === 0xe2 || (opcode === 0xe1 && zero) || (opcode === 0xe0 && !zero))
        ) {
          this.registers.ip = (this.registers.ip + displacement) & WORD_MASK;
        }
      }
      return true;
    }

    if (opcode === 0xcd) {
      const interruptNumber = this.fetchByte();
      this.gas.charge(INTERRUPT_GAS_COST);
      if (interruptNumber === 0x20) {
        this.stopped = true;
        return true;
      }
      if (this.interruptHandler === undefined) {
        throw new UnsupportedInterruptError(interruptNumber);
      }

      if (this.interruptHandler(interruptNumber, this.registers, this.memory) === "halt") {
        this.stopped = true;
      }
      return true;
    }

    if (opcode === 0xf4) {
      this.stopped = true;
      return true;
    }

    this.unsupported(opcode, instructionAddress);
    return false;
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

  private fetchSignedByte(): number {
    const value = this.fetchByte();
    return value < 0x80 ? value : value - 0x100;
  }

  private fetchSignedWord(): number {
    const value = this.fetchWord();
    return value < 0x8000 ? value : value - 0x1_0000;
  }

  private readPrefix(opcode: number): boolean {
    switch (opcode) {
      case 0x26:
        this.segmentOverride = this.registers.es;
        return true;
      case 0x2e:
        this.segmentOverride = this.registers.cs;
        return true;
      case 0x36:
        this.segmentOverride = this.registers.ss;
        return true;
      case 0x3e:
        this.segmentOverride = this.registers.ds;
        return true;
      case 0xf2:
        this.repeatPrefix = "repne";
        return true;
      case 0xf3:
        this.repeatPrefix = "repe";
        return true;
      default:
        return false;
    }
  }

  private executeStringInstruction(opcode: number, instructionStartIp: number): boolean {
    if (opcode < 0xa4 || opcode > 0xaf || opcode === 0xa8 || opcode === 0xa9) return false;
    const operation = opcode & 0xfe;
    if (![0xa4, 0xa6, 0xaa, 0xac, 0xae].includes(operation)) return false;
    const width: OperandWidth = (opcode & 1) === 0 ? 8 : 16;
    const bytes = width >>> 3;
    const repeating = this.repeatPrefix !== undefined;
    if (repeating && this.registers.cx === 0) return true;

    const sourceSegment = this.segmentOverride ?? this.registers.ds;
    const sourceOffset = this.registers.si;
    const destinationOffset = this.registers.di;
    const source = operation === 0xa4 || operation === 0xa6 || operation === 0xac
      ? this.readSegmentedValue(sourceSegment, sourceOffset, width)
      : 0;
    const destination = operation === 0xa6 || operation === 0xae
      ? this.readSegmentedValue(this.registers.es, destinationOffset, width)
      : 0;

    switch (operation) {
      case 0xa4:
        this.writeSegmentedValue(this.registers.es, destinationOffset, width, source);
        break;
      case 0xa6:
        this.executeAlu(7, source, destination, width);
        break;
      case 0xaa:
        this.writeSegmentedValue(
          this.registers.es,
          destinationOffset,
          width,
          this.readRegister(0, width),
        );
        break;
      case 0xac:
        this.writeRegister(0, width, source);
        break;
      case 0xae:
        this.executeAlu(7, this.readRegister(0, width), destination, width);
        break;
      default:
        return false;
    }

    const direction = (this.registers.flags & FLAG_DF) === 0 ? bytes : -bytes;
    if (operation === 0xa4 || operation === 0xa6 || operation === 0xac) {
      this.registers.si = (this.registers.si + direction) & WORD_MASK;
    }
    if (operation === 0xa4 || operation === 0xa6 || operation === 0xaa || operation === 0xae) {
      this.registers.di = (this.registers.di + direction) & WORD_MASK;
    }

    if (repeating) {
      this.registers.cx = (this.registers.cx - 1) & WORD_MASK;
      const zero = (this.registers.flags & FLAG_ZF) !== 0;
      const continueCompare = operation !== 0xa6 && operation !== 0xae ||
        (this.repeatPrefix === "repe" && zero) ||
        (this.repeatPrefix === "repne" && !zero);
      if (this.registers.cx !== 0 && continueCompare) {
        this.registers.ip = instructionStartIp;
      }
    }
    return true;
  }

  private readSegmentedValue(segment: number, offset: number, width: OperandWidth): number {
    if (width === 8) return this.memory.readSegmentedByte(segment, offset);
    return this.readSegmentedWord(segment, offset);
  }

  private writeSegmentedValue(
    segment: number,
    offset: number,
    width: OperandWidth,
    value: number,
  ): void {
    if (width === 8) this.memory.writeSegmentedByte(segment, offset, value & 0xff);
    else this.writeSegmentedWord(segment, offset, value & WORD_MASK);
  }

  private executeArithmeticOpcode(opcode: number): boolean {
    const operation = (opcode >>> 3) & 7;
    const lowOpcode = opcode & 7;
    if (opcode < (operation << 3) || opcode > (operation << 3) + 5) return false;

    if (lowOpcode <= 3) {
      const width: OperandWidth = (lowOpcode & 1) === 0 ? 8 : 16;
      const modRm = this.decodeModRm();
      const toRegister = (lowOpcode & 2) !== 0;
      const left = toRegister
        ? this.readRegister(modRm.register, width)
        : this.readOperand(modRm.operand, width);
      const right = toRegister
        ? this.readOperand(modRm.operand, width)
        : this.readRegister(modRm.register, width);
      const result = this.executeAlu(operation, left, right, width);
      if (operation !== 7) {
        if (toRegister) this.writeRegister(modRm.register, width, result);
        else this.writeOperand(modRm.operand, width, result);
      }
      return true;
    }

    const width: OperandWidth = lowOpcode === 4 ? 8 : 16;
    const immediate = width === 8 ? this.fetchByte() : this.fetchWord();
    const result = this.executeAlu(operation, this.readRegister(0, width), immediate, width);
    if (operation !== 7) this.writeRegister(0, width, result);
    return true;
  }

  private executeAlu(operation: number, left: number, right: number, width: OperandWidth): number {
    const mask = width === 8 ? 0xff : WORD_MASK;
    const sign = width === 8 ? 0x80 : 0x8000;
    const carry = (this.registers.flags & FLAG_CF) !== 0 ? 1 : 0;
    switch (operation) {
      case 0:
        return this.setArithmeticFlags(left, right, 0, width);
      case 1:
        return this.setLogicFlags(left | right, width);
      case 2:
        return this.setArithmeticFlags(left, right, carry, width);
      case 3:
        return this.setArithmeticFlags(left, right, carry, width, true);
      case 4:
        return this.setLogicFlags(left & right, width);
      case 5:
      case 7:
        return this.setArithmeticFlags(left, right, 0, width, true);
      case 6:
        return this.setLogicFlags(left ^ right, width);
      default:
        return left & mask;
    }
  }

  private executeShift(
    operation: number,
    value: number,
    count: number,
    width: OperandWidth,
  ): number {
    if (count === 0) return value;
    this.gas.charge(BigInt(count - 1));
    const mask = width === 8 ? 0xff : WORD_MASK;
    const sign = width === 8 ? 0x80 : 0x8000;
    let result = value & mask;
    let carry = (this.registers.flags & FLAG_CF) !== 0;
    const isRotate = operation <= 3;
    for (let index = 0; index < count; index += 1) {
      const previousCarry = carry;
      switch (operation) {
        case 0:
          carry = (result & sign) !== 0;
          result = ((result << 1) | Number(carry)) & mask;
          break;
        case 1:
          carry = (result & 1) !== 0;
          result = (result >>> 1) | (Number(carry) * sign);
          break;
        case 2:
          carry = (result & sign) !== 0;
          result = ((result << 1) | Number(previousCarry)) & mask;
          break;
        case 3:
          carry = (result & 1) !== 0;
          result = (result >>> 1) | (Number(previousCarry) * sign);
          break;
        case 4:
        case 6:
          carry = (result & sign) !== 0;
          result = (result << 1) & mask;
          break;
        case 5:
          carry = (result & 1) !== 0;
          result >>>= 1;
          break;
        case 7:
          carry = (result & 1) !== 0;
          result = (result >>> 1) | (result & sign);
          break;
        default:
          return value;
      }
    }

    if (isRotate) {
      this.registers.flags = (this.registers.flags & ~FLAG_CF) | (carry ? FLAG_CF : 0);
      if (count === 1) {
        const overflow = operation === 0 || operation === 2
          ? ((result & sign) !== 0) !== carry
          : ((result & sign) !== 0) !== ((result & (sign >>> 1)) !== 0);
        this.registers.flags = (this.registers.flags & ~FLAG_OF) | (overflow ? FLAG_OF : 0);
      }
      return result;
    }

    let flags = this.registers.flags & ~(FLAG_CF | FLAG_PF | FLAG_ZF | FLAG_SF);
    if (carry) flags |= FLAG_CF;
    if ((result & sign) !== 0) flags |= FLAG_SF;
    if (result === 0) flags |= FLAG_ZF;
    if (hasEvenParity(result & 0xff)) flags |= FLAG_PF;
    if (count === 1) {
      const overflow = operation === 4 || operation === 6
        ? ((result & sign) !== 0) !== carry
        : operation === 5
          ? (value & sign) !== 0
          : false;
      flags = (flags & ~FLAG_OF) | (overflow ? FLAG_OF : 0);
    }
    this.registers.flags = flags | 0x0002;
    return result;
  }

  private executeMultiplyDivide(operation: number, operand: number, width: OperandWidth): void {
    const mask = width === 8 ? 0xff : WORD_MASK;
    const accumulator = width === 8 ? this.readRegister(0, 8) : this.registers.ax;
    if (operation === 4 || operation === 5) {
      const signed = operation === 5;
      const left = signed ? signExtend(accumulator, width) : BigInt(accumulator);
      const right = signed ? signExtend(operand, width) : BigInt(operand);
      const product = left * right;
      if (width === 8) {
        const bits = BigInt.asUintN(16, product);
        this.registers.ax = Number(bits);
        const high = Number(bits >> 8n);
        const overflow = signed
          ? product !== BigInt.asIntN(8, product)
          : high !== 0;
        this.setCarryOverflow(overflow);
      } else {
        const bits = BigInt.asUintN(32, product);
        this.registers.ax = Number(bits & 0xffffn);
        this.registers.dx = Number(bits >> 16n);
        const high = Number(bits >> 16n);
        const overflow = signed
          ? product !== BigInt.asIntN(16, product)
          : high !== 0;
        this.setCarryOverflow(overflow);
      }
      return;
    }

    const signed = operation === 7;
    const divisor = signed ? signExtend(operand, width) : BigInt(operand & mask);
    const dividend = width === 8
      ? signed
        ? signExtend(this.registers.ax, 16)
        : BigInt(this.registers.ax)
      : signed
        ? signExtend((this.registers.dx << 16) | this.registers.ax, 32)
        : (BigInt(this.registers.dx) << 16n) | BigInt(this.registers.ax);
    if (divisor === 0n) throw new CpuDivideError();

    const quotient = dividend / divisor;
    const remainder = dividend % divisor;
    const quotientMinimum = signed ? -(1n << BigInt(width - 1)) : 0n;
    const quotientMaximum = signed
      ? (1n << BigInt(width - 1)) - 1n
      : (1n << BigInt(width)) - 1n;
    if (quotient < quotientMinimum || quotient > quotientMaximum) throw new CpuDivideError();

    if (width === 8) {
      this.writeRegister(0, 8, Number(BigInt.asUintN(8, quotient)));
      this.writeRegister(4, 8, Number(BigInt.asUintN(8, remainder)));
    } else {
      this.registers.ax = Number(BigInt.asUintN(16, quotient));
      this.registers.dx = Number(BigInt.asUintN(16, remainder));
    }
  }

  private setCarryOverflow(value: boolean): void {
    this.registers.flags = (this.registers.flags & ~(FLAG_CF | FLAG_OF)) |
      (value ? FLAG_CF | FLAG_OF : 0);
  }

  private setArithmeticFlags(
    left: number,
    right: number,
    carry: number,
    width: OperandWidth,
    subtract = false,
  ): number {
    const mask = width === 8 ? 0xff : WORD_MASK;
    const sign = width === 8 ? 0x80 : 0x8000;
    const a = left & mask;
    const b = right & mask;
    const full = subtract ? a - b - carry : a + b + carry;
    const result = full & mask;
    const overflow = subtract
      ? ((a ^ b) & (a ^ result) & sign) !== 0
      : ((~(a ^ b) & (a ^ result) & sign) !== 0);
    const carryOut = subtract ? full < 0 : full > mask;
    const auxiliaryCarry = subtract
      ? (a & 0x0f) < ((b & 0x0f) + carry)
      : ((a & 0x0f) + (b & 0x0f) + carry) > 0x0f;
    this.writeStatusFlags(result, width, carryOut, overflow, auxiliaryCarry);
    return result;
  }

  private setLogicFlags(value: number, width: OperandWidth): number {
    const mask = width === 8 ? 0xff : WORD_MASK;
    const result = value & mask;
    this.setSZPFlags(result, width);
    this.registers.flags &= ~(FLAG_CF | FLAG_OF);
    return result;
  }

  private setSZPFlags(result: number, width: OperandWidth): void {
    const mask = width === 8 ? 0xff : WORD_MASK;
    const sign = width === 8 ? 0x80 : 0x8000;
    let flags = this.registers.flags & ~(FLAG_PF | FLAG_ZF | FLAG_SF);
    if ((result & mask) === 0) flags |= FLAG_ZF;
    if ((result & sign) !== 0) flags |= FLAG_SF;
    if (hasEvenParity(result & 0xff)) flags |= FLAG_PF;
    this.registers.flags = flags | 0x0002;
  }

  private executeDecimalAdjust(subtract: boolean): void {
    const original = this.getByteRegister(0);
    const oldCarry = (this.registers.flags & FLAG_CF) !== 0;
    const oldAuxiliary = (this.registers.flags & FLAG_AF) !== 0;
    let result = original;
    let carry = oldCarry;
    let auxiliary = false;
    if ((original & 0x0f) > 9 || oldAuxiliary) {
      result = subtract ? result - 6 : result + 6;
      auxiliary = true;
    }
    if (original > 0x99 || oldCarry) {
      result = subtract ? result - 0x60 : result + 0x60;
      carry = true;
    } else {
      carry = false;
    }
    result &= 0xff;
    this.setByteRegister(0, result);
    this.setSZPFlags(result, 8);
    this.registers.flags = (this.registers.flags & ~(FLAG_CF | FLAG_AF)) |
      (carry ? FLAG_CF : 0) |
      (auxiliary ? FLAG_AF : 0);
  }

  private executeAsciiAdjust(subtract: boolean): void {
    const al = this.getByteRegister(0);
    const adjust = (al & 0x0f) > 9 || (this.registers.flags & FLAG_AF) !== 0;
    let ax = this.registers.ax;
    if (adjust) {
      ax = subtract ? (ax - 0x0106) & WORD_MASK : (ax + 0x0106) & WORD_MASK;
    }
    this.registers.ax = (ax & 0xff00) | (ax & 0x000f);
    this.registers.flags = (this.registers.flags & ~(FLAG_CF | FLAG_AF)) |
      (adjust ? FLAG_CF | FLAG_AF : 0);
  }

  private writeStatusFlags(
    result: number,
    width: OperandWidth,
    carry: boolean,
    overflow: boolean,
    auxiliaryCarry: boolean,
  ): void {
    let flags = this.registers.flags & ~(FLAG_CF | FLAG_OF | FLAG_AF | FLAG_ZF | FLAG_SF);
    if (carry) flags |= FLAG_CF;
    if (overflow) flags |= FLAG_OF;
    if (auxiliaryCarry) flags |= FLAG_AF;
    this.registers.flags = flags | 0x0002;
    this.setSZPFlags(result, width);
  }

  private condition(code: number): boolean {
    const carry = (this.registers.flags & FLAG_CF) !== 0;
    const parity = (this.registers.flags & FLAG_PF) !== 0;
    const zero = (this.registers.flags & FLAG_ZF) !== 0;
    const sign = (this.registers.flags & FLAG_SF) !== 0;
    const overflow = (this.registers.flags & FLAG_OF) !== 0;
    switch (code) {
      case 0: return overflow;
      case 1: return !overflow;
      case 2: return carry;
      case 3: return !carry;
      case 4: return zero;
      case 5: return !zero;
      case 6: return carry || zero;
      case 7: return !carry && !zero;
      case 8: return sign;
      case 9: return !sign;
      case 10: return parity;
      case 11: return !parity;
      case 12: return sign !== overflow;
      case 13: return sign === overflow;
      case 14: return zero || sign !== overflow;
      case 15: return !zero && sign === overflow;
      default: return false;
    }
  }

  private decodeModRm(): ModRm {
    const value = this.fetchByte();
    const mode = value >>> 6;
    const register = (value >>> 3) & 7;
    const rm = value & 7;
    if (mode === 3) return { mode, register, operand: { registerIndex: rm } };

    const registers = this.registers;
    let offset: number;
    let usesStackSegment = false;
    switch (rm) {
      case 0: offset = registers.bx + registers.si; break;
      case 1: offset = registers.bx + registers.di; break;
      case 2:
        offset = registers.bp + registers.si;
        usesStackSegment = true;
        break;
      case 3:
        offset = registers.bp + registers.di;
        usesStackSegment = true;
        break;
      case 4: offset = registers.si; break;
      case 5: offset = registers.di; break;
      case 6:
        if (mode === 0) offset = this.fetchWord();
        else {
          offset = registers.bp;
          usesStackSegment = true;
        }
        break;
      default: offset = registers.bx; break;
    }
    if (mode === 1) offset += this.fetchSignedByte();
    else if (mode === 2) offset += this.fetchSignedWord();
    return {
      mode,
      register,
      operand: {
        segment: this.segmentOverride ?? (usesStackSegment ? registers.ss : registers.ds),
        offset: offset & WORD_MASK,
      },
    };
  }

  private readOperand(operand: Operand, width: OperandWidth): number {
    if (operand.registerIndex !== undefined) return this.readRegister(operand.registerIndex, width);
    const segment = operand.segment!;
    const offset = operand.offset!;
    if (width === 8) return this.memory.readSegmentedByte(segment, offset);
    return this.readSegmentedWord(segment, offset);
  }

  private writeOperand(operand: Operand, width: OperandWidth, value: number): void {
    if (operand.registerIndex !== undefined) {
      this.writeRegister(operand.registerIndex, width, value);
      return;
    }
    const segment = operand.segment!;
    const offset = operand.offset!;
    if (width === 8) this.memory.writeSegmentedByte(segment, offset, value & 0xff);
    else this.writeSegmentedWord(segment, offset, value & WORD_MASK);
  }

  private readRegister(index: number, width: OperandWidth): number {
    if (width === 16) return this.registers[GENERAL_REGISTERS[index]!]!;
    return this.getByteRegister(index);
  }

  private writeRegister(index: number, width: OperandWidth, value: number): void {
    if (width === 16) {
      this.registers[GENERAL_REGISTERS[index]!] = value & WORD_MASK;
      return;
    }
    this.setByteRegister(index, value);
  }

  private getByteRegister(index: number): number {
    const base = this.registers[GENERAL_REGISTERS[index & 3]!]!;
    return index < 4 ? base & 0xff : (base >>> 8) & 0xff;
  }

  private setByteRegister(index: number, value: number): void {
    const register = GENERAL_REGISTERS[index & 3]!;
    const current = this.registers[register];
    this.registers[register] = index < 4
      ? (current & 0xff00) | (value & 0xff)
      : (current & 0x00ff) | ((value & 0xff) << 8);
  }

  private getSegmentRegister(index: number): number {
    return this.registers[SEGMENT_REGISTERS[index]!];
  }

  private setSegmentRegister(index: number, value: number): void {
    this.registers[SEGMENT_REGISTERS[index]!] = value & WORD_MASK;
  }

  private readSegmentedWord(segment: number, offset: number): number {
    return this.memory.readSegmentedByte(segment, offset) |
      (this.memory.readSegmentedByte(segment, (offset + 1) & WORD_MASK) << 8);
  }

  private writeSegmentedWord(segment: number, offset: number, value: number): void {
    this.memory.writeSegmentedByte(segment, offset, value & 0xff);
    this.memory.writeSegmentedByte(segment, (offset + 1) & WORD_MASK, value >>> 8);
  }

  private pushWord(value: number): void {
    this.registers.sp = (this.registers.sp - 2) & WORD_MASK;
    this.writeSegmentedWord(this.registers.ss, this.registers.sp, value);
  }

  private popWord(): number {
    const value = this.readSegmentedWord(this.registers.ss, this.registers.sp);
    this.registers.sp = (this.registers.sp + 2) & WORD_MASK;
    return value;
  }

  private unsupported(opcode: number, address: number): never {
    throw new UnsupportedOpcodeError(opcode, address);
  }
}

function hasEvenParity(value: number): boolean {
  let bits = value & 0xff;
  bits ^= bits >>> 4;
  bits &= 0x0f;
  return ((0x9669 >>> bits) & 1) === 1;
}

function signExtend(value: number, width: number): bigint {
  const mask = (1 << width) - 1;
  const sign = 1 << (width - 1);
  const normalized = value & mask;
  return BigInt((normalized ^ sign) - sign);
}

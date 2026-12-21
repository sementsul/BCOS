import { RealModeMemory } from "./memory.js";

const UINT8_MASK = 0xff;
const UINT16_MASK = 0xffff;
const PARITY_FLAG = 0x0004;
const AUXILIARY_FLAG = 0x0010;
const ZERO_FLAG = 0x0040;
const SIGN_FLAG = 0x0080;
const CARRY_FLAG = 0x0001;
const DIRECTION_FLAG = 0x0400;
const OVERFLOW_FLAG = 0x0800;
const RESERVED_FLAG = 0x0002;
const TRAP_FLAG = 0x0100;
const INTERRUPT_FLAG = 0x0200;

type SegmentOverride = 0 | 1 | 2 | 3 | null; // ES=0, CS=1, SS=2, DS=3, null=none

export interface Cpu8086Registers {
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

export interface Cpu8086Result {
  readonly reason: "halted" | "instruction-limit";
  readonly instructionsExecuted: number;
  readonly cs: number;
  readonly ip: number;
}

export interface CpuHardwareInterruptSource {
  readonly vector: number;
  readonly intervalInstructions: number;
}

export type CpuInterruptHandler = (
  vector: number,
  registers: Cpu8086Registers,
  memory: RealModeMemory,
) => void | "unhandled";

export interface CpuPortIo {
  readByte(port: number): number;
  writeByte(port: number, value: number): void;
}

class DeterministicPortIo implements CpuPortIo {
  private readonly ports = new Uint8Array(0x1_0000);

  readByte(port: number): number {
    return this.ports[this.normalizePort(port)]!;
  }

  writeByte(port: number, value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > UINT8_MASK) {
      throw new RangeError("I/O port value must be an unsigned byte.");
    }
    this.ports[this.normalizePort(port)] = value;
  }

  private normalizePort(port: number): number {
    if (!Number.isInteger(port) || port < 0 || port > UINT16_MASK) {
      throw new RangeError("I/O port address must be an unsigned 16-bit value.");
    }
    return port;
  }
}

export interface EffectiveAddress {
  segment: number;
  offset: number;
  linear: number;
}

export class UnsupportedOpcodeError extends Error {
  readonly opcode: number;
  readonly cs: number;
  readonly ip: number;

  constructor(opcode: number, cs: number, ip: number) {
    super(
      `Unsupported 8086 opcode 0x${opcode.toString(16).padStart(2, "0")} at ${cs.toString(16).padStart(4, "0")}:${ip.toString(16).padStart(4, "0")}.`,
    );
    this.name = "UnsupportedOpcodeError";
    this.opcode = opcode;
    this.cs = cs;
    this.ip = ip;
  }
}

export class CpuDivideError extends Error {
  constructor() {
    super("8086 divide error: divisor is zero or quotient does not fit.");
    this.name = "CpuDivideError";
  }
}

export class UnsupportedInterruptError extends Error {
  readonly interruptNumber: number;

  constructor(interruptNumber: number) {
    super(`No real-mode handler is installed for interrupt 0x${interruptNumber.toString(16).padStart(2, "0")}.`);
    this.name = "UnsupportedInterruptError";
    this.interruptNumber = interruptNumber;
  }
}

export class Cpu8086 {
  readonly registers: Cpu8086Registers = {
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
    flags: RESERVED_FLAG,
  };

  halted = false;
  private segmentOverride: SegmentOverride = null;
  private repPrefix = false;
  private repzPrefix = false;
  private hardwareInterruptVector: number | undefined = undefined;
  private hardwareInterruptInterval = 0;
  private hardwareInterruptCountdown = 0;
  private keyboardInterruptInterval = 0;
  private keyboardInterruptCountdown = 0;

  constructor(
    readonly memory: RealModeMemory,
    private readonly interruptHandler?: CpuInterruptHandler,
    private readonly portIo: CpuPortIo = new DeterministicPortIo(),
  ) {}

  /**
   * Registers a deterministic hardware-interrupt source.
   *
   * The interval is counted in executed 8086 instructions, not wall-clock
   * time, so consensus executions remain reproducible.
   */
  setHardwareInterrupt(vector: number, intervalInstructions: number): void {
    if (!Number.isInteger(vector) || vector < 0 || vector > 0xff) {
      throw new RangeError("Hardware interrupt vector must be an unsigned byte.");
    }
    if (!Number.isInteger(intervalInstructions) || intervalInstructions <= 0) {
      throw new RangeError("Hardware interrupt interval must be a positive integer.");
    }
    this.hardwareInterruptVector = vector;
    this.hardwareInterruptInterval = intervalInstructions;
    this.hardwareInterruptCountdown = intervalInstructions;
  }

  /**
   * Registers a deterministic keyboard IRQ (INT 09h) source, by the same
   * executed-instruction clock used for the timer source.
   */
  setKeyboardInterrupt(intervalInstructions: number): void {
    if (!Number.isInteger(intervalInstructions) || intervalInstructions <= 0) {
      throw new RangeError("Keyboard interrupt interval must be a positive integer.");
    }
    this.keyboardInterruptInterval = intervalInstructions;
    this.keyboardInterruptCountdown = intervalInstructions;
  }

  raiseHardwareInterrupt(vectorOverride?: number): void {
    const vector = vectorOverride ?? this.hardwareInterruptVector;
    if (vector === undefined) return;
    if (this.interruptHandler !== undefined) {
      if (this.interruptHandler(vector, this.registers, this.memory) !== "unhandled") {
        return;
      }
    }
    const vectorAddress = vector * 4;
    const targetIp = this.memory.readWord(0, vectorAddress);
    const targetCs = this.memory.readWord(0, vectorAddress + 2);
    if (targetIp === 0 && targetCs === 0) {
      throw new UnsupportedInterruptError(vector);
    }
    const savedFlags = this.registers.flags;
    this.pushWord(savedFlags);
    this.pushWord(this.registers.cs);
    this.pushWord(this.registers.ip);
    this.registers.flags = (savedFlags & ~(INTERRUPT_FLAG | TRAP_FLAG)) | RESERVED_FLAG;
    this.registers.cs = targetCs;
    this.registers.ip = targetIp;
  }

  step(): boolean {
    if (this.halted) {
      return true;
    }
    let raised = false;
    const interruptEnabled = (this.registers.flags & INTERRUPT_FLAG) !== 0;
    if (interruptEnabled && this.hardwareInterruptInterval > 0 && this.hardwareInterruptCountdown === 0) {
      this.raiseHardwareInterrupt();
      this.hardwareInterruptCountdown = this.hardwareInterruptInterval;
      raised = true;
    }
    if (interruptEnabled && this.keyboardInterruptInterval > 0 && this.keyboardInterruptCountdown === 0) {
      this.raiseHardwareInterrupt(0x09);
      this.keyboardInterruptCountdown = this.keyboardInterruptInterval;
      raised = true;
    }
    if (raised) {
      return false;
    }
    if (this.hardwareInterruptInterval > 0 && this.hardwareInterruptCountdown > 0) this.hardwareInterruptCountdown -= 1;
    if (this.keyboardInterruptInterval > 0 && this.keyboardInterruptCountdown > 0) this.keyboardInterruptCountdown -= 1;

    this.segmentOverride = null;
    this.repPrefix = false;
    this.repzPrefix = false;

    const instructionStartIp = this.registers.ip;
    let opcode = this.fetchByte();

    // Handle prefixes
    while (true) {
      if (opcode === 0x26) { this.segmentOverride = 0; opcode = this.fetchByte(); continue; } // ES:
      if (opcode === 0x2e) { this.segmentOverride = 1; opcode = this.fetchByte(); continue; } // CS:
      if (opcode === 0x36) { this.segmentOverride = 2; opcode = this.fetchByte(); continue; } // SS:
      if (opcode === 0x3e) { this.segmentOverride = 3; opcode = this.fetchByte(); continue; } // DS:
      if (opcode === 0xf3) { this.repPrefix = true; this.repzPrefix = false; opcode = this.fetchByte(); continue; }   // REP/REPE
      if (opcode === 0xf2) { this.repzPrefix = true; this.repPrefix = false; opcode = this.fetchByte(); continue; }  // REPNE
      break;
    }

    const instructionCs = this.registers.cs;
    const instructionIp = instructionStartIp;

    if (opcode === 0x90) { return false; }
    if (opcode >= 0x91 && opcode <= 0x97) { // XCHG AX,r16
      const register = opcode - 0x90;
      const value = this.registers.ax;
      this.registers.ax = this.readRegister16(register);
      this.writeRegister16(register, value);
      return false;
    }
    if (opcode === 0xf4) { this.halted = true; return true; }
    if (opcode === 0x98) { // CBW
      const al = this.readRegister8(0);
      this.registers.ax = (this.registers.ax & 0x00ff) | (al & 0x80 ? 0xff00 : 0);
      return false;
    }
    if (opcode === 0x99) { // CWD
      this.registers.dx = this.registers.ax & 0x8000 ? UINT16_MASK : 0;
      return false;
    }
    if (opcode === 0xfa || opcode === 0xfb) { this.setFlag(INTERRUPT_FLAG, opcode === 0xfb); return false; }
    if (opcode === 0xfc || opcode === 0xfd) { this.setFlag(DIRECTION_FLAG, opcode === 0xfd); return false; }
    if (opcode === 0xf8) { this.setFlag(CARRY_FLAG, false); return false; }  // CLC
    if (opcode === 0xf9) { this.setFlag(CARRY_FLAG, true); return false; }   // STC
    if (opcode === 0xf5) { this.setFlag(CARRY_FLAG, !(this.registers.flags & CARRY_FLAG)); return false; } // CMC
    if (opcode >= 0xe4 && opcode <= 0xe7) {
      this.executeImmediatePortIo(opcode);
      return false;
    }
    if (opcode >= 0xec && opcode <= 0xef) {
      this.executeDxPortIo(opcode);
      return false;
    }
    if (opcode >= 0x6c && opcode <= 0x6f) {
      if (this.executePortStringInstruction(opcode)) {
        this.registers.ip = instructionStartIp;
      }
      return false;
    }

    if (opcode >= 0xb8 && opcode <= 0xbf) {
      this.writeRegister16(opcode - 0xb8, this.fetchWord());
      return false;
    }
    if (opcode >= 0xb0 && opcode <= 0xb7) {
      this.writeRegister8(opcode - 0xb0, this.fetchByte());
      return false;
    }
    if (opcode >= 0x40 && opcode <= 0x47) {
      const index = opcode - 0x40;
      const value = this.readRegister16(index);
      const result = (value + 1) & UINT16_MASK;
      this.writeRegister16(index, result);
      this.updateIncDecFlags(value, result, true);
      return false;
    }
    if (opcode >= 0x48 && opcode <= 0x4f) {
      const index = opcode - 0x48;
      const value = this.readRegister16(index);
      const result = (value - 1) & UINT16_MASK;
      this.writeRegister16(index, result);
      this.updateIncDecFlags(value, result, false);
      return false;
    }
    if (opcode >= 0x50 && opcode <= 0x57) {
      this.pushWord(this.readRegister16(opcode - 0x50));
      return false;
    }
    if (opcode >= 0x58 && opcode <= 0x5f) {
      this.writeRegister16(opcode - 0x58, this.popWord());
      return false;
    }
    if (opcode === 0x06 || opcode === 0x0e || opcode === 0x16 || opcode === 0x1e) {
      this.pushWord(this.readSegmentRegister((opcode >>> 3) & 0x03));
      return false;
    }
    if (opcode === 0x07 || opcode === 0x17 || opcode === 0x1f) {
      this.writeSegmentRegister((opcode >>> 3) & 0x03, this.popWord());
      return false;
    }
    if (opcode === 0x8e || opcode === 0x8c) {
      this.executeMovSegmentRegister(opcode, instructionCs, instructionIp);
      return false;
    }
    if (opcode === 0x8d) { // LEA
      const modrm = this.fetchByte();
      const mod = (modrm >>> 6) & 0x03;
      const reg = (modrm >>> 3) & 0x07;
      const rm = modrm & 0x07;
      if (mod === 3) throw new UnsupportedOpcodeError(opcode, instructionCs, instructionIp);
      const address = this.decodeModrm(mod, rm);
      this.writeRegister16(reg, address.offset);
      return false;
    }
    if (opcode === 0xeb) {
      const displacement = this.toSigned8(this.fetchByte());
      this.registers.ip = (this.registers.ip + displacement) & UINT16_MASK;
      return false;
    }
    if (opcode >= 0xa4 && opcode <= 0xaf && opcode !== 0xa8 && opcode !== 0xa9) {
      if (this.executeStringInstruction(opcode)) {
        this.registers.ip = instructionStartIp;
      }
      return false;
    }
    if (opcode === 0xe8) {
      const displacement = this.toSigned16(this.fetchWord());
      this.pushWord(this.registers.ip);
      this.registers.ip = (this.registers.ip + displacement) & UINT16_MASK;
      return false;
    }
    if (opcode === 0xe9) {
      const displacement = this.toSigned16(this.fetchWord());
      this.registers.ip = (this.registers.ip + displacement) & UINT16_MASK;
      return false;
    }
    if (opcode >= 0xa0 && opcode <= 0xa3) { // MOV accumulator, moffs
      const offset = this.fetchWord();
      const segment = this.segmentOverride === null
        ? this.registers.ds
        : this.segmentOverride === 0
          ? this.registers.es
          : this.segmentOverride === 1
            ? this.registers.cs
            : this.segmentOverride === 2
              ? this.registers.ss
              : this.registers.ds;
      const isWord = (opcode & 1) !== 0;
      const isStore = (opcode & 2) !== 0;
      if (isStore) {
        if (isWord) this.memory.writeWord(segment, offset, this.registers.ax);
        else this.memory.writeByte(segment, offset, this.registers.ax & 0xff);
      } else if (isWord) {
        this.registers.ax = this.memory.readWord(segment, offset);
      } else {
        this.registers.ax = (this.registers.ax & 0xff00) | this.memory.readByte(segment, offset);
      }
      return false;
    }
    if (opcode >= 0x70 && opcode <= 0x7f) {
      const displacement = this.toSigned8(this.fetchByte());
      const shouldJump = this.evalCondJump(opcode);
      if (shouldJump) {
        this.registers.ip = (this.registers.ip + displacement) & UINT16_MASK;
      }
      return false;
    }
    if (opcode === 0xe0) {
      const displacement = this.toSigned8(this.fetchByte());
      this.registers.cx = (this.registers.cx - 1) & UINT16_MASK;
      if (this.registers.cx !== 0 && (this.registers.flags & ZERO_FLAG) === 0) {
        this.registers.ip = (this.registers.ip + displacement) & UINT16_MASK;
      }
      return false;
    }
    if (opcode === 0xe1) {
      const displacement = this.toSigned8(this.fetchByte());
      this.registers.cx = (this.registers.cx - 1) & UINT16_MASK;
      if (this.registers.cx !== 0 && (this.registers.flags & ZERO_FLAG) !== 0) {
        this.registers.ip = (this.registers.ip + displacement) & UINT16_MASK;
      }
      return false;
    }
    if (opcode === 0xe2) {
      const displacement = this.toSigned8(this.fetchByte());
      this.registers.cx = (this.registers.cx - 1) & UINT16_MASK;
      if (this.registers.cx !== 0) {
        this.registers.ip = (this.registers.ip + displacement) & UINT16_MASK;
      }
      return false;
    }
    if (opcode === 0xe3) {
      const displacement = this.toSigned8(this.fetchByte());
      if (this.registers.cx === 0) {
        this.registers.ip = (this.registers.ip + displacement) & UINT16_MASK;
      }
      return false;
    }
    if (opcode === 0xcc) {
      // INT3: one-byte software interrupt. The return address is the byte
      // after the opcode, which the prefetch already left in IP.
      const vector = 3;
      if (this.interruptHandler !== undefined) {
        if (this.interruptHandler(vector, this.registers, this.memory) !== "unhandled") {
          return false;
        }
      }
      const vectorAddress = vector * 4;
      const targetIp = this.memory.readWord(0, vectorAddress);
      const targetCs = this.memory.readWord(0, vectorAddress + 2);
      if (targetIp === 0 && targetCs === 0) {
        throw new UnsupportedInterruptError(vector);
      }
      const savedFlags = this.registers.flags;
      this.pushWord(savedFlags);
      this.pushWord(this.registers.cs);
      this.pushWord(this.registers.ip);
      this.registers.flags = (savedFlags & ~(INTERRUPT_FLAG | TRAP_FLAG)) | RESERVED_FLAG;
      this.registers.cs = targetCs;
      this.registers.ip = targetIp;
      return false;
    }
    if (opcode === 0xcd) {
      const vector = this.fetchByte();
      if (this.interruptHandler !== undefined) {
        if (this.interruptHandler(vector, this.registers, this.memory) !== "unhandled") {
          return false;
        }
      }
      const vectorAddress = vector * 4;
      const targetIp = this.memory.readWord(0, vectorAddress);
      const targetCs = this.memory.readWord(0, vectorAddress + 2);
      if (targetIp === 0 && targetCs === 0) {
        throw new UnsupportedInterruptError(vector);
      }
      const savedFlags = this.registers.flags;
      this.pushWord(savedFlags);
      this.pushWord(this.registers.cs);
      this.pushWord(this.registers.ip);
      this.registers.flags = (savedFlags & ~(INTERRUPT_FLAG | TRAP_FLAG)) | RESERVED_FLAG;
      this.registers.cs = targetCs;
      this.registers.ip = targetIp;
      return false;
    }
    if (opcode === 0x9a) { // CALL FAR ptr16:16
      const offset = this.fetchWord();
      const segment = this.fetchWord();
      this.pushWord(this.registers.cs);
      this.pushWord(this.registers.ip);
      this.registers.cs = segment;
      this.registers.ip = offset;
      return false;
    }
    if (opcode === 0xea) { // JMP FAR ptr16:16
      const offset = this.fetchWord();
      const segment = this.fetchWord();
      this.registers.cs = segment;
      this.registers.ip = offset;
      return false;
    }
    if (opcode === 0xc3) { // RET near
      this.registers.ip = this.popWord();
      return false;
    }
    if (opcode === 0xcb) { // RET far
      this.registers.ip = this.popWord();
      this.registers.cs = this.popWord();
      return false;
    }
    if (opcode === 0xca) { // RET far with immediate
      const immediate = this.fetchWord();
      this.registers.ip = this.popWord();
      this.registers.cs = this.popWord();
      this.registers.sp = (this.registers.sp + immediate) & UINT16_MASK;
      return false;
    }
    if (opcode === 0xcf) { // IRET
      this.registers.ip = this.popWord();
      this.registers.cs = this.popWord();
      this.registers.flags = (this.popWord() | RESERVED_FLAG) & UINT16_MASK;
      return false;
    }
    if (opcode === 0x9c) { // PUSHF
      this.pushWord(this.registers.flags);
      return false;
    }
    if (opcode === 0x9d) { // POPF
      this.registers.flags = this.popWord() | RESERVED_FLAG;
      return false;
    }
    if (opcode === 0x9f) { // LAHF
      this.registers.ax = (this.registers.ax & 0xff00) | (this.registers.flags & 0xff);
      return false;
    }
    if (opcode === 0x9e) { // SAHF
      this.registers.flags = (this.registers.flags & ~0xff) | (this.registers.ax & 0xff) | RESERVED_FLAG;
      return false;
    }

    // Memory-operand instructions (MOV reg,mem / mem,reg etc.) - need modrm decode
    if (opcode === 0x8a || opcode === 0x8b || opcode === 0x88 || opcode === 0x89) {
      this.executeMovMemReg(opcode);
      return false;
    }
    if (opcode === 0x8c || opcode === 0x8e) { // MOV sr,reg / MOV reg,sr - already handled above
    }
    if (opcode === 0xc4 || opcode === 0xc5) { // LES / LDS
      this.executeLdsLes(opcode, instructionCs, instructionIp);
      return false;
    }
    if (opcode === 0xc6 || opcode === 0xc7) { // MOV r/m8|16, immediate
      this.executeMovImmediateToRm(opcode, instructionCs, instructionIp);
      return false;
    }
    if (opcode === 0x8f) { // POP r/m16
      this.executePopRm(instructionCs, instructionIp);
      return false;
    }
    if (opcode === 0xf6 || opcode === 0xf7) { // Group 3: TEST/NOT/NEG/MUL/IMUL/DIV/IDIV
      this.executeGroup3(opcode, instructionCs, instructionIp);
      return false;
    }
    if (opcode === 0xfe) { // Group 4: INC/DEC r/m8
      this.executeGroup4(instructionCs, instructionIp);
      return false;
    }
    if (opcode === 0xff) { // Group 5: INC/DEC/CALL/JMP/PUSH r/m16
      this.executeGroup5(instructionCs, instructionIp);
      return false;
    }
    if (opcode === 0x86 || opcode === 0x87) { // XCHG
      this.executeXchg(opcode);
      return false;
    }
    if (opcode === 0xd7) { // XLAT
      this.executeXlat();
      return false;
    }

    // Immediate to accumulator (00xxx10w): ADD/OR/ADC/SBB/AND/SUB/XOR/CMP AL/AX,imm — no ModRM byte.
    if ((opcode & 0xc6) === 0x04) {
      const aluOp = (opcode >>> 3) & 0x07;
      const isWord = (opcode & 0x01) !== 0;
      const immediate = isWord ? this.fetchWord() : this.fetchByte();
      const left = this.readRegister8Or16(0, isWord);
      const carry = (this.registers.flags & CARRY_FLAG) !== 0 ? 1 : 0;
      let result = 0;
      switch (aluOp) {
        case 0: result = left + immediate; this.updateAddFlags(left, immediate, result, isWord); break;
        case 1: result = left | immediate; this.updateLogicFlags(result, isWord ? 16 : 8); break;
        case 2: result = left + immediate + carry; this.updateAdcFlags(left, immediate, result, isWord); break;
        case 3: result = left - immediate - carry; this.updateSbbFlags(left, immediate, result, isWord); break;
        case 4: result = left & immediate; this.updateLogicFlags(result, isWord ? 16 : 8); break;
        case 5: result = left - immediate; this.updateSubFlags(left, immediate, result, isWord); break;
        case 6: result = left ^ immediate; this.updateLogicFlags(result, isWord ? 16 : 8); break;
        case 7: result = left - immediate; this.updateSubFlags(left, immediate, result, isWord); break;
      }
      if (aluOp !== 7) {
        this.writeRegister8Or16(0, result, isWord);
      }
      return false;
    }
    if (opcode === 0xa8 || opcode === 0xa9) {
      const isWord = opcode === 0xa9;
      const immediate = isWord ? this.fetchWord() : this.fetchByte();
      const left = this.readRegister8Or16(0, isWord);
      this.updateLogicFlags(left & immediate, isWord ? 16 : 8);
      return false;
    }

    // Arithmetic/Logic with memory operands (8-bit and 16-bit)
    if ((opcode & 0xf8) === 0x00) { // ADD [modrm], reg8 / ADD reg8, [modrm]
      this.executeAluMemReg(opcode);
      return false;
    }
    if ((opcode & 0xf8) === 0x08) { // OR
      this.executeAluMemReg(opcode);
      return false;
    }
    if ((opcode & 0xf8) === 0x10) { // ADC
      this.executeAluMemReg(opcode);
      return false;
    }
    if ((opcode & 0xf8) === 0x18) { // SBB
      this.executeAluMemReg(opcode);
      return false;
    }
    if ((opcode & 0xf8) === 0x20) { // AND
      this.executeAluMemReg(opcode);
      return false;
    }
    if ((opcode & 0xf8) === 0x28) { // SUB
      this.executeAluMemReg(opcode);
      return false;
    }
    if ((opcode & 0xf8) === 0x30) { // XOR
      this.executeAluMemReg(opcode);
      return false;
    }
    if ((opcode & 0xf8) === 0x38) { // CMP
      this.executeAluMemReg(opcode);
      return false;
    }

    // Immediate to reg/mem
    if (opcode === 0x80 || opcode === 0x81 || opcode === 0x82 || opcode === 0x83) {
      this.executeAluImm(opcode);
      return false;
    }

    // TEST
    if (opcode === 0x84 || opcode === 0x85) {
      this.executeTest(opcode);
      return false;
    }

    // Shift/rotate
    if ((opcode >= 0xd0 && opcode <= 0xd3) || opcode === 0xc0 || opcode === 0xc1) {
      this.executeShiftRotate(opcode);
      return false;
    }

    throw new UnsupportedOpcodeError(opcode, instructionCs, instructionIp);
  }

  private evalCondJump(opcode: number): boolean {
    const carry = (this.registers.flags & CARRY_FLAG) !== 0;
    const zero = (this.registers.flags & ZERO_FLAG) !== 0;
    const sign = (this.registers.flags & SIGN_FLAG) !== 0;
    const overflow = (this.registers.flags & OVERFLOW_FLAG) !== 0;
    const parity = (this.registers.flags & PARITY_FLAG) !== 0;
    switch (opcode) {
      case 0x70: return overflow;      // JO
      case 0x71: return !overflow;     // JNO
      case 0x72: return carry;         // JB/JC/JNAE
      case 0x73: return !carry;        // JNB/JNC/JAE
      case 0x74: return zero;          // JZ/JE
      case 0x75: return !zero;         // JNZ/JNE
      case 0x76: return carry || zero; // JBE/JNA
      case 0x77: return !(carry || zero); // JNBE/JA
      case 0x78: return sign;          // JS
      case 0x79: return !sign;         // JNS
      case 0x7a: return parity;        // JP/JPE
      case 0x7b: return !parity;       // JNP/JPO
      case 0x7c: return sign !== overflow; // JL/JNGE
      case 0x7d: return sign === overflow; // JNL/JGE
      case 0x7e: return zero || (sign !== overflow); // JLE/JNG
      case 0x7f: return !zero && (sign === overflow); // JNLE/JG
      default: return false;
    }
  }

  private peekByte(): number {
    return this.memory.readByte(this.registers.cs, this.registers.ip);
  }

  private executeMovMemReg(opcode: number): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const reg = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    const isRegDest = (opcode & 0x02) !== 0; // 8A=reg<-mem, 8B=reg<-mem, 88=mem<-reg, 89=mem<-reg
    const isWord = (opcode & 0x01) !== 0;    // 8A/88=byte, 8B/89=word

    if (mod === 3) {
      if (isRegDest) {
        this.writeRegister8Or16(reg, this.readRegister8Or16(rm, isWord), isWord);
      } else {
        this.writeRegister8Or16(rm, this.readRegister8Or16(reg, isWord), isWord);
      }
      return;
    }

    const ea = this.decodeModrm(mod, rm);
    if (isRegDest) {
      const val = isWord ? this.memory.readWord(ea.segment, ea.offset) : this.memory.readByte(ea.segment, ea.offset);
      this.writeRegister8Or16(reg, val, isWord);
    } else {
      const val = this.readRegister8Or16(reg, isWord);
      if (isWord) this.memory.writeWord(ea.segment, ea.offset, val); else this.memory.writeByte(ea.segment, ea.offset, val);
    }
  }

  private executeMovSegmentRegister(
    opcode: number,
    instructionCs: number,
    instructionIp: number,
  ): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const segmentIndex = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    if (segmentIndex > 3 || (opcode === 0x8e && segmentIndex === 1)) {
      throw new UnsupportedOpcodeError(opcode, instructionCs, instructionIp);
    }

    if (mod === 3) {
      if (opcode === 0x8c) {
        this.writeRegister16(rm, this.readSegmentRegister(segmentIndex));
      } else {
        this.writeSegmentRegister(segmentIndex, this.readRegister16(rm));
      }
      return;
    }

    const address = this.decodeModrm(mod, rm);
    if (opcode === 0x8c) {
      this.memory.writeWord(address.segment, address.offset, this.readSegmentRegister(segmentIndex));
    } else {
      this.writeSegmentRegister(segmentIndex, this.memory.readWord(address.segment, address.offset));
    }
  }

  private executeMovImmediateToRm(
    opcode: number,
    instructionCs: number,
    instructionIp: number,
  ): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const extension = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    if (extension !== 0) {
      throw new UnsupportedOpcodeError(opcode, instructionCs, instructionIp);
    }

    const isWord = opcode === 0xc7;
    if (mod === 3) {
      const immediate = isWord ? this.fetchWord() : this.fetchByte();
      this.writeRegister8Or16(rm, immediate, isWord);
      return;
    }

    const address = this.decodeModrm(mod, rm);
    const immediate = isWord ? this.fetchWord() : this.fetchByte();
    if (isWord) this.memory.writeWord(address.segment, address.offset, immediate);
    else this.memory.writeByte(address.segment, address.offset, immediate);
  }

  private executePopRm(instructionCs: number, instructionIp: number): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const extension = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    if (extension !== 0) {
      throw new UnsupportedOpcodeError(0x8f, instructionCs, instructionIp);
    }
    if (mod === 3) {
      this.writeRegister16(rm, this.popWord());
      return;
    }
    const address = this.decodeModrm(mod, rm);
    this.memory.writeWord(address.segment, address.offset, this.popWord());
  }

  private executeImmediatePortIo(opcode: number): void {
    const port = this.fetchByte();
    const isWord = (opcode & 1) !== 0;
    const isOutput = (opcode & 2) !== 0;
    if (isOutput) this.writePortValue(port, this.registers.ax, isWord);
    else this.writeRegister8Or16(0, this.readPortValue(port, isWord), isWord);
  }

  private executeDxPortIo(opcode: number): void {
    const isWord = (opcode & 1) !== 0;
    const isOutput = (opcode & 2) !== 0;
    if (isOutput) this.writePortValue(this.registers.dx, this.registers.ax, isWord);
    else this.writeRegister8Or16(0, this.readPortValue(this.registers.dx, isWord), isWord);
  }

  private readPortValue(port: number, isWord: boolean): number {
    const low = this.portIo.readByte(port);
    validatePortByte(low);
    if (!isWord) return low;
    const high = this.portIo.readByte((port + 1) & UINT16_MASK);
    validatePortByte(high);
    return low | (high << 8);
  }

  private writePortValue(port: number, value: number, isWord: boolean): void {
    this.portIo.writeByte(port, value & UINT8_MASK);
    if (isWord) {
      this.portIo.writeByte((port + 1) & UINT16_MASK, (value >>> 8) & UINT8_MASK);
    }
  }

  private executePortStringInstruction(opcode: number): boolean {
    const isWord = (opcode & 1) !== 0;
    const isInput = opcode === 0x6c || opcode === 0x6d;
    const repeating = this.repPrefix || this.repzPrefix;
    if (repeating && this.registers.cx === 0) return false;

    if (isInput) {
      const value = this.readPortValue(this.registers.dx, isWord);
      if (isWord) this.memory.writeWord(this.registers.es, this.registers.di, value);
      else this.memory.writeByte(this.registers.es, this.registers.di, value);
    } else {
      const sourceSegment = this.segmentOverride === null
        ? this.registers.ds
        : this.segmentOverride === 0
          ? this.registers.es
          : this.segmentOverride === 1
            ? this.registers.cs
            : this.segmentOverride === 2
              ? this.registers.ss
              : this.registers.ds;
      const value = isWord
        ? this.memory.readWord(sourceSegment, this.registers.si)
        : this.memory.readByte(sourceSegment, this.registers.si);
      this.writePortValue(this.registers.dx, value, isWord);
    }

    const step = (this.registers.flags & DIRECTION_FLAG) !== 0
      ? (isWord ? -2 : -1)
      : (isWord ? 2 : 1);
    if (isInput) this.registers.di = (this.registers.di + step) & UINT16_MASK;
    else this.registers.si = (this.registers.si + step) & UINT16_MASK;

    if (!repeating) return false;
    this.registers.cx = (this.registers.cx - 1) & UINT16_MASK;
    return this.registers.cx !== 0;
  }

  private executeStringInstruction(opcode: number): boolean {
    const operation = opcode & 0xfe;
    const isWord = (opcode & 1) !== 0;
    const elementSize = isWord ? 2 : 1;
    const repeating = this.repPrefix || this.repzPrefix;
    if (repeating && this.registers.cx === 0) return false;

    const sourceSegment = this.segmentOverride === null
      ? this.registers.ds
      : this.segmentOverride === 0
        ? this.registers.es
        : this.segmentOverride === 1
          ? this.registers.cs
          : this.segmentOverride === 2
            ? this.registers.ss
            : this.registers.ds;
    const source = operation === 0xa4 || operation === 0xa6 || operation === 0xac
      ? isWord
        ? this.memory.readWord(sourceSegment, this.registers.si)
        : this.memory.readByte(sourceSegment, this.registers.si)
      : 0;
    const destination = operation === 0xa6 || operation === 0xae
      ? isWord
        ? this.memory.readWord(this.registers.es, this.registers.di)
        : this.memory.readByte(this.registers.es, this.registers.di)
      : 0;

    switch (operation) {
      case 0xa4:
        if (isWord) this.memory.writeWord(this.registers.es, this.registers.di, source);
        else this.memory.writeByte(this.registers.es, this.registers.di, source);
        break;
      case 0xa6:
        this.updateSubFlags(source, destination, source - destination, isWord);
        break;
      case 0xaa:
        if (isWord) this.memory.writeWord(this.registers.es, this.registers.di, this.registers.ax);
        else this.memory.writeByte(this.registers.es, this.registers.di, this.registers.ax & 0xff);
        break;
      case 0xac:
        this.writeRegister8Or16(0, source, isWord);
        break;
      case 0xae:
        this.updateSubFlags(
          this.readRegister8Or16(0, isWord),
          destination,
          this.readRegister8Or16(0, isWord) - destination,
          isWord,
        );
        break;
      default:
        return false;
    }

    const step = (this.registers.flags & DIRECTION_FLAG) !== 0 ? -elementSize : elementSize;
    if (operation === 0xa4 || operation === 0xa6 || operation === 0xac) {
      this.registers.si = (this.registers.si + step) & UINT16_MASK;
    }
    if (operation === 0xa4 || operation === 0xa6 || operation === 0xaa || operation === 0xae) {
      this.registers.di = (this.registers.di + step) & UINT16_MASK;
    }

    if (!repeating) return false;
    this.registers.cx = (this.registers.cx - 1) & UINT16_MASK;
    if (this.registers.cx === 0) return false;
    if (operation === 0xa6 || operation === 0xae) {
      const zero = (this.registers.flags & ZERO_FLAG) !== 0;
      return this.repPrefix ? zero : !zero;
    }
    return true;
  }

  private executeGroup3(
    opcode: number,
    instructionCs: number,
    instructionIp: number,
  ): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const operation = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    const isWord = opcode === 0xf7;
    const mask = isWord ? 0xffff : 0xff;
    let address: EffectiveAddress | undefined;
    if (mod !== 3) address = this.decodeModrm(mod, rm);

    const readOperand = (): number => mod === 3
      ? this.readRegister8Or16(rm, isWord)
      : isWord
        ? this.memory.readWord(address!.segment, address!.offset)
        : this.memory.readByte(address!.segment, address!.offset);
    const writeOperand = (value: number): void => {
      if (mod === 3) {
        this.writeRegister8Or16(rm, value & mask, isWord);
      } else if (isWord) {
        this.memory.writeWord(address!.segment, address!.offset, value & mask);
      } else {
        this.memory.writeByte(address!.segment, address!.offset, value & mask);
      }
    };

    const operand = readOperand();
    if (operation === 0) {
      const immediate = isWord ? this.fetchWord() : this.fetchByte();
      this.updateLogicFlags(operand & immediate, isWord ? 16 : 8);
      return;
    }
    if (operation === 1) {
      throw new UnsupportedOpcodeError(opcode, instructionCs, instructionIp);
    }
    if (operation === 2) {
      writeOperand(~operand);
      return;
    }
    if (operation === 3) {
      const result = -operand;
      this.updateSubFlags(0, operand, result, isWord);
      writeOperand(result);
      return;
    }
    if (operation === 4 || operation === 5) {
      const accumulator = isWord ? this.registers.ax : this.readRegister8(0);
      const left = operation === 5
        ? (isWord ? this.toSigned16(accumulator) : this.toSigned8(accumulator))
        : accumulator;
      const right = operation === 5
        ? (isWord ? this.toSigned16(operand) : this.toSigned8(operand))
        : operand;
      const product = left * right;
      if (isWord) {
        const bits = Number(BigInt.asUintN(32, BigInt(product)));
        this.registers.ax = bits & 0xffff;
        this.registers.dx = bits >>> 16;
        const overflow = operation === 5
          ? product < -0x8000 || product > 0x7fff
          : this.registers.dx !== 0;
        this.setFlag(CARRY_FLAG, overflow);
        this.setFlag(OVERFLOW_FLAG, overflow);
      } else {
        this.registers.ax = product & 0xffff;
        const overflow = operation === 5
          ? product < -0x80 || product > 0x7f
          : (this.registers.ax & 0xff00) !== 0;
        this.setFlag(CARRY_FLAG, overflow);
        this.setFlag(OVERFLOW_FLAG, overflow);
      }
      return;
    }

    const divisor = operation === 7
      ? (isWord ? this.toSigned16(operand) : this.toSigned8(operand))
      : operand;
    if (divisor === 0) throw new CpuDivideError();
    const dividend = isWord
      ? operation === 7
        ? Number(BigInt.asIntN(32, (BigInt(this.registers.dx) << 16n) | BigInt(this.registers.ax)))
        : this.registers.dx * 0x1_0000 + this.registers.ax
      : operation === 7
        ? this.toSigned16(this.registers.ax)
        : this.registers.ax;
    const quotient = operation === 7
      ? Math.trunc(dividend / divisor)
      : Math.floor(dividend / divisor);
    const remainder = dividend % divisor;
    const minimum = operation === 7 ? -(1 << (isWord ? 15 : 7)) : 0;
    const maximum = operation === 7
      ? (1 << (isWord ? 15 : 7)) - 1
      : mask;
    if (quotient < minimum || quotient > maximum) throw new CpuDivideError();

    if (isWord) {
      this.registers.ax = quotient & 0xffff;
      this.registers.dx = remainder & 0xffff;
    } else {
      this.writeRegister8(0, quotient & 0xff);
      this.writeRegister8(4, remainder & 0xff);
    }
  }

  private executeGroup4(instructionCs: number, instructionIp: number): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const operation = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    if (operation > 1) {
      throw new UnsupportedOpcodeError(0xfe, instructionCs, instructionIp);
    }

    let address: EffectiveAddress | undefined;
    if (mod !== 3) address = this.decodeModrm(mod, rm);
    const value = mod === 3
      ? this.readRegister8(rm)
      : this.memory.readByte(address!.segment, address!.offset);
    const increment = operation === 0;
    const result = increment ? (value + 1) & UINT8_MASK : (value - 1) & UINT8_MASK;
    if (mod === 3) this.writeRegister8(rm, result);
    else this.memory.writeByte(address!.segment, address!.offset, result);
    this.updateIncDecFlags(value, result, increment, 8);
  }

  private executeGroup5(instructionCs: number, instructionIp: number): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const operation = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    let address: EffectiveAddress | undefined;
    if (mod !== 3) address = this.decodeModrm(mod, rm);
    const value = mod === 3
      ? this.readRegister16(rm)
      : this.memory.readWord(address!.segment, address!.offset);

    switch (operation) {
      case 0: {
        const result = (value + 1) & UINT16_MASK;
        this.updateIncDecFlags(value, result, true);
        this.writeRmWord(mod, rm, address, result);
        return;
      }
      case 1: {
        const result = (value - 1) & UINT16_MASK;
        this.updateIncDecFlags(value, result, false);
        this.writeRmWord(mod, rm, address, result);
        return;
      }
      case 2:
        this.pushWord(this.registers.ip);
        this.registers.ip = value;
        return;
      case 3: {
        if (mod === 3) throw new UnsupportedOpcodeError(0xff, instructionCs, instructionIp);
        const segment = this.memory.readWord(address!.segment, (address!.offset + 2) & UINT16_MASK);
        this.pushWord(this.registers.cs);
        this.pushWord(this.registers.ip);
        this.registers.cs = segment;
        this.registers.ip = value;
        return;
      }
      case 4:
        this.registers.ip = value;
        return;
      case 5: {
        if (mod === 3) throw new UnsupportedOpcodeError(0xff, instructionCs, instructionIp);
        this.registers.cs = this.memory.readWord(address!.segment, (address!.offset + 2) & UINT16_MASK);
        this.registers.ip = value;
        return;
      }
      case 6:
        this.pushWord(value);
        return;
      default:
        throw new UnsupportedOpcodeError(0xff, instructionCs, instructionIp);
    }
  }

  private writeRmWord(
    mod: number,
    rm: number,
    address: EffectiveAddress | undefined,
    value: number,
  ): void {
    if (mod === 3) this.writeRegister16(rm, value);
    else this.memory.writeWord(address!.segment, address!.offset, value);
  }

  private executeLdsLes(
    opcode: number,
    instructionCs: number,
    instructionIp: number,
  ): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const reg = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    if (mod === 3) {
      throw new UnsupportedOpcodeError(opcode, instructionCs, instructionIp);
    }
    const ea = this.decodeModrm(mod, rm);
    const offset = this.memory.readWord(ea.segment, ea.offset);
    const segment = this.memory.readWord(ea.segment, (ea.offset + 2) & 0xffff);
    this.writeRegister16(reg, offset);
    if (opcode === 0xc4) this.registers.es = segment;
    else this.registers.ds = segment;
  }

  private executeRepMovsb(): void {
    const count = this.registers.cx;
    const dir = (this.registers.flags & DIRECTION_FLAG) !== 0;
    for (let i = 0; i < count; i++) {
      const srcSeg = this.segmentOverride !== null ? this.segmentOverride : 3; // DS default
      const dstSeg = 0; // ES
      const val = this.memory.readByte(srcSeg === 0 ? this.registers.es : srcSeg === 3 ? this.registers.ds : srcSeg === 2 ? this.registers.ss : this.registers.cs, dir ? this.registers.si : this.registers.si);
      // Actually MOVSB always DS:SI -> ES:DI
      const srcVal = this.memory.readByte(this.registers.ds, this.registers.si);
      this.memory.writeByte(this.registers.es, this.registers.di, srcVal);
      if (dir) {
        this.registers.si = (this.registers.si - 1) & UINT16_MASK;
        this.registers.di = (this.registers.di - 1) & UINT16_MASK;
      } else {
        this.registers.si = (this.registers.si + 1) & UINT16_MASK;
        this.registers.di = (this.registers.di + 1) & UINT16_MASK;
      }
    }
    this.registers.cx = 0;
  }

  private executeMovsb(): void {
    const dir = (this.registers.flags & DIRECTION_FLAG) !== 0;
    const srcVal = this.memory.readByte(this.registers.ds, this.registers.si);
    this.memory.writeByte(this.registers.es, this.registers.di, srcVal);
    if (dir) {
      this.registers.si = (this.registers.si - 1) & UINT16_MASK;
      this.registers.di = (this.registers.di - 1) & UINT16_MASK;
    } else {
      this.registers.si = (this.registers.si + 1) & UINT16_MASK;
      this.registers.di = (this.registers.di + 1) & UINT16_MASK;
    }
  }

  private executeXchg(opcode: number): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const reg = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    const isWord = (opcode & 0x01) !== 0;
    if (mod === 3) {
      const r1 = isWord ? this.readRegister16(reg) : this.readRegister8(reg);
      const r2 = isWord ? this.readRegister16(rm) : this.readRegister8(rm);
      if (isWord) { this.writeRegister16(reg, r2); this.writeRegister16(rm, r1); }
      else { this.writeRegister8(reg, r2); this.writeRegister8(rm, r1); }
    } else {
      const ea = this.decodeModrm(mod, rm);
      const regVal = isWord ? this.readRegister16(reg) : this.readRegister8(reg);
      const memVal = isWord ? this.memory.readWord(ea.segment, ea.offset) : this.memory.readByte(ea.segment, ea.offset);
      if (isWord) { this.writeRegister16(reg, memVal); this.memory.writeWord(ea.segment, ea.offset, regVal); }
      else { this.writeRegister8(reg, memVal); this.memory.writeByte(ea.segment, ea.offset, regVal); }
    }
  }

  private executeXlat(): void {
    const al = this.registers.ax & 0xff;
    const segment = this.segmentOverride === null
      ? this.registers.ds
      : this.segmentOverride === 0
        ? this.registers.es
        : this.segmentOverride === 1
          ? this.registers.cs
          : this.segmentOverride === 2
            ? this.registers.ss
            : this.registers.ds;
    const offset = (this.registers.bx + al) & UINT16_MASK;
    const val = this.memory.readByte(segment, offset);
    this.registers.ax = (this.registers.ax & 0xff00) | val;
  }

  private executeAluMemReg(opcode: number): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const reg = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    const isRegDest = (opcode & 0x02) !== 0;
    const isWord = (opcode & 0x01) !== 0;
    const aluOp = (opcode >>> 3) & 0x07;

    if (mod === 3) {
      const rmVal = this.readRegister8Or16(rm, isWord);
      const regVal = this.readRegister8Or16(reg, isWord);
      const left = isRegDest ? regVal : rmVal;
      const right = isRegDest ? rmVal : regVal;
      const carryIn = (this.registers.flags & CARRY_FLAG) !== 0 ? 1 : 0;
      let result = left;
      switch (aluOp) {
        case 0:
          result = left + right;
          this.updateAddFlags(left, right, result, isWord);
          break;
        case 1:
          result = left | right;
          this.updateLogicFlags(result, isWord ? 16 : 8);
          break;
        case 2:
          result = left + right + carryIn;
          this.updateAdcFlags(left, right, result, isWord);
          break;
        case 3:
          result = left - right - carryIn;
          this.updateSbbFlags(left, right, result, isWord);
          break;
        case 4:
          result = left & right;
          this.updateLogicFlags(result, isWord ? 16 : 8);
          break;
        case 5:
          result = left - right;
          this.updateSubFlags(left, right, result, isWord);
          break;
        case 6:
          result = left ^ right;
          this.updateLogicFlags(result, isWord ? 16 : 8);
          break;
        case 7:
          result = left - right;
          this.updateSubFlags(left, right, result, isWord);
          break;
      }
      if (aluOp !== 7) {
        const destination = isRegDest ? reg : rm;
        this.writeRegister8Or16(destination, result, isWord);
      }
      return;
    }

    const ea = this.decodeModrm(mod, rm);
    const memVal = isWord ? this.memory.readWord(ea.segment, ea.offset) : this.memory.readByte(ea.segment, ea.offset);
    const regVal = isWord ? this.readRegister16(reg) : this.readRegister8(reg);
    let result = 0;

    const carry = (this.registers.flags & CARRY_FLAG) !== 0;
    const c = carry ? 1 : 0;

    switch (aluOp) {
      case 0: // ADD
        result = regVal + memVal + (isRegDest ? 0 : 0);
        if (isRegDest) { this.writeRegister8Or16(reg, result, isWord); this.updateAddFlags(regVal, memVal, result, isWord); }
        else { this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateAddFlags(memVal, regVal, result, isWord); }
        break;
      case 1: // OR
        result = regVal | memVal;
        if (isRegDest) { this.writeRegister8Or16(reg, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); }
        else { this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); }
        break;
      case 2: // ADC
        result = regVal + memVal + c;
        if (isRegDest) { this.writeRegister8Or16(reg, result, isWord); this.updateAdcFlags(regVal, memVal, result, isWord); }
        else { this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateAdcFlags(memVal, regVal, result, isWord); }
        break;
      case 3: // SBB
        result = isRegDest ? regVal - memVal - c : memVal - regVal - c;
        if (isRegDest) { this.writeRegister8Or16(reg, result, isWord); this.updateSbbFlags(regVal, memVal, result, isWord); }
        else { this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateSbbFlags(memVal, regVal, result, isWord); }
        break;
      case 4: // AND
        result = regVal & memVal;
        if (isRegDest) { this.writeRegister8Or16(reg, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); }
        else { this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); }
        break;
      case 5: // SUB
        result = isRegDest ? regVal - memVal : memVal - regVal;
        if (isRegDest) { this.writeRegister8Or16(reg, result, isWord); this.updateSubFlags(regVal, memVal, result, isWord); }
        else { this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateSubFlags(memVal, regVal, result, isWord); }
        break;
      case 6: // XOR
        result = regVal ^ memVal;
        if (isRegDest) { this.writeRegister8Or16(reg, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); }
        else { this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); }
        break;
      case 7: // CMP
        result = isRegDest ? regVal - memVal : memVal - regVal;
        if (isRegDest) { this.updateSubFlags(regVal, memVal, result, isWord); }
        else { this.updateSubFlags(memVal, regVal, result, isWord); }
        break;
    }
  }

  private executeAluImm(opcode: number): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const aluOp = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    const isWord = (opcode & 0x01) !== 0;
    const signExtend = (opcode & 0x03) === 0x03; // 83 = sign-extended byte
    // Memory displacement bytes precede the immediate in the encoded form.
    const address = mod === 3 ? undefined : this.decodeModrm(mod, rm);
    const imm = signExtend ? this.toSigned8(this.fetchByte()) : (isWord ? this.fetchWord() : this.fetchByte());

    if (mod === 3) {
      const regVal = isWord ? this.readRegister16(rm) : this.readRegister8(rm);
      let result = 0;
      const carry = (this.registers.flags & CARRY_FLAG) !== 0;
      const c = carry ? 1 : 0;
      switch (aluOp) {
        case 0: result = regVal + imm; this.writeRegister8Or16(rm, result, isWord); this.updateAddFlags(regVal, imm, result, isWord); break; // ADD
        case 1: result = regVal | imm; this.writeRegister8Or16(rm, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); break; // OR
        case 2: result = regVal + imm + c; this.writeRegister8Or16(rm, result, isWord); this.updateAdcFlags(regVal, imm, result, isWord); break; // ADC
        case 3: result = regVal - imm - c; this.writeRegister8Or16(rm, result, isWord); this.updateSbbFlags(regVal, imm, result, isWord); break; // SBB
        case 4: result = regVal & imm; this.writeRegister8Or16(rm, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); break; // AND
        case 5: result = regVal - imm; this.writeRegister8Or16(rm, result, isWord); this.updateSubFlags(regVal, imm, result, isWord); break; // SUB
        case 6: result = regVal ^ imm; this.writeRegister8Or16(rm, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); break; // XOR
        case 7: result = regVal - imm; this.updateSubFlags(regVal, imm, result, isWord); break; // CMP
      }
    } else {
      const memVal = isWord
        ? this.memory.readWord(address!.segment, address!.offset)
        : this.memory.readByte(address!.segment, address!.offset);
      let result = 0;
      const carry = (this.registers.flags & CARRY_FLAG) !== 0;
      const c = carry ? 1 : 0;
      switch (aluOp) {
        case 0: result = memVal + imm; this.memory.writeWordOrByte(address!.segment, address!.offset, result, isWord); this.updateAddFlags(memVal, imm, result, isWord); break;
        case 1: result = memVal | imm; this.memory.writeWordOrByte(address!.segment, address!.offset, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); break;
        case 2: result = memVal + imm + c; this.memory.writeWordOrByte(address!.segment, address!.offset, result, isWord); this.updateAdcFlags(memVal, imm, result, isWord); break;
        case 3: result = memVal - imm - c; this.memory.writeWordOrByte(address!.segment, address!.offset, result, isWord); this.updateSbbFlags(memVal, imm, result, isWord); break;
        case 4: result = memVal & imm; this.memory.writeWordOrByte(address!.segment, address!.offset, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); break;
        case 5: result = memVal - imm; this.memory.writeWordOrByte(address!.segment, address!.offset, result, isWord); this.updateSubFlags(memVal, imm, result, isWord); break;
        case 6: result = memVal ^ imm; this.memory.writeWordOrByte(address!.segment, address!.offset, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); break;
        case 7: result = memVal - imm; this.updateSubFlags(memVal, imm, result, isWord); break;
      }
    }
  }

  private executeTest(opcode: number): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const reg = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    const isWord = (opcode & 0x01) !== 0;

    if (mod === 3) {
      const r1 = isWord ? this.readRegister16(reg) : this.readRegister8(reg);
      const r2 = isWord ? this.readRegister16(rm) : this.readRegister8(rm);
      this.updateLogicFlags(r1 & r2, isWord ? 16 : 8);
    } else {
      const ea = this.decodeModrm(mod, rm);
      const regVal = isWord ? this.readRegister16(reg) : this.readRegister8(reg);
      const memVal = isWord ? this.memory.readWord(ea.segment, ea.offset) : this.memory.readByte(ea.segment, ea.offset);
      this.updateLogicFlags(regVal & memVal, isWord ? 16 : 8);
    }
  }

  private executeShiftRotate(opcode: number): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const op = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    const isWord = (opcode & 0x01) !== 0;

    let val: number;
    let addr: { segment: number; offset: number } | null = null;
    if (mod === 3) {
      val = isWord ? this.readRegister16(rm) : this.readRegister8(rm);
    } else {
      addr = this.decodeModrm(mod, rm)!;
      val = isWord ? this.memory.readWord(addr.segment, addr.offset) : this.memory.readByte(addr.segment, addr.offset);
    }

    const count = opcode === 0xd2 || opcode === 0xd3
      ? this.registers.cx & 0x1f
      : opcode === 0xc0 || opcode === 0xc1
        ? this.fetchByte() & 0x1f
        : 1;
    if (count === 0) return;

    let result = val;
    let carry = false;
    let overflow = false;

    for (let i = 0; i < count; i++) {
      const msb = isWord ? (result >>> 15) & 1 : (result >>> 7) & 1;
      const lsb = result & 1;
      const oldCarry = (this.registers.flags & CARRY_FLAG) !== 0;

      switch (op) {
        case 0: // ROL
          carry = msb !== 0;
          result = ((result << 1) | msb) & (isWord ? 0xffff : 0xff);
          if (i === count - 1) overflow = carry !== (((result >>> (isWord ? 15 : 7)) & 1) !== 0);
          break;
        case 1: // ROR
          carry = lsb !== 0;
          result = (result >>> 1) | (lsb << (isWord ? 15 : 7));
          if (i === count - 1) overflow = carry !== (((result >>> (isWord ? 14 : 6)) & 1) !== 0);
          break;
        case 2: // RCL
          result = ((result << 1) | (oldCarry ? 1 : 0)) & (isWord ? 0xffff : 0xff);
          carry = msb !== 0;
          if (i === count - 1) overflow = carry !== (((result >>> (isWord ? 15 : 7)) & 1) !== 0);
          break;
        case 3: // RCR
          result = (result >>> 1) | (oldCarry ? (1 << (isWord ? 15 : 7)) : 0);
          carry = lsb !== 0;
          if (i === count - 1) overflow = carry !== (((result >>> (isWord ? 14 : 6)) & 1) !== 0);
          break;
        case 4: // SHL/SAL
        case 6: // SHL/SAL (same)
          carry = msb !== 0;
          result = (result << 1) & (isWord ? 0xffff : 0xff);
          if (i === count - 1) overflow = carry !== (((result >>> (isWord ? 15 : 7)) & 1) !== 0);
          break;
        case 5: // SHR
          carry = lsb !== 0;
          result = result >>> 1;
          if (i === count - 1) overflow = carry !== (((result >>> (isWord ? 15 : 7)) & 1) !== 0);
          break;
        case 7: // SAR
          carry = lsb !== 0;
          result = (result >>> 1) | (msb << (isWord ? 15 : 7));
          if (i === count - 1) overflow = false; // OF undefined for SAR
          break;
      }
      if (i === count - 1) {
        this.setFlag(CARRY_FLAG, carry);
        this.setFlag(OVERFLOW_FLAG, overflow);
      }
    }

    if (mod === 3) {
      if (isWord) this.writeRegister16(rm, result); else this.writeRegister8(rm, result);
    } else {
      if (isWord) this.memory.writeWord(addr!.segment, addr!.offset, result); else this.memory.writeByte(addr!.segment, addr!.offset, result);
    }
    this.updateSzpFlags(result, isWord ? 16 : 8);
  }

  private decodeModrm(mod: number, rm: number): EffectiveAddress {
    let base = 0;
    let index = 0;
    let disp = 0;
    let segment = this.registers.ds;
    const usesStackSegment = rm === 2 || rm === 3 || (rm === 6 && mod !== 0);

    if (this.segmentOverride !== null) {
      segment = this.segmentOverride === 0 ? this.registers.es : this.segmentOverride === 1 ? this.registers.cs : this.segmentOverride === 2 ? this.registers.ss : this.registers.ds;
    } else if (usesStackSegment) {
      segment = this.registers.ss;
    }

    const addrTable: (() => number)[] = [
      () => this.registers.bx + this.registers.si,
      () => this.registers.bx + this.registers.di,
      () => this.registers.bp + this.registers.si,
      () => this.registers.bp + this.registers.di,
      () => this.registers.si,
      () => this.registers.di,
      () => this.registers.bp,
      () => this.registers.bx,
    ];

    if (mod === 0) {
      if (rm === 6) { disp = this.fetchWord(); } // Direct address
      else { base = (addrTable[rm] ?? (() => 0))(); }
    } else if (mod === 1) {
      disp = this.toSigned8(this.fetchByte());
      base = (addrTable[rm] ?? (() => 0))();
    } else if (mod === 2) {
      disp = this.toSigned16(this.fetchWord());
      base = (addrTable[rm] ?? (() => 0))();
    } else { // mod === 3: register
      throw new Error("decodeModrm called with mod=3");
    }

    const offset = (base + disp) & UINT16_MASK;
    const linear = ((segment << 4) + offset) & 0xfffff;
    return { segment, offset, linear };
  }

  private readRegister8Or16(index: number, isWord: boolean): number {
    return isWord ? this.readRegister16(index) : this.readRegister8(index);
  }

  private writeRegister8Or16(index: number, value: number, isWord: boolean): void {
    if (isWord) this.writeRegister16(index, value); else this.writeRegister8(index, value);
  }

  private updateAddFlags(a: number, b: number, result: number, isWord: boolean): void {
    const mask = isWord ? 0xffff : 0xff;
    const signBit = isWord ? 0x8000 : 0x80;
    const carry = (result & (mask + 1)) !== 0;
    const overflow = ((a ^ result) & (b ^ result) & signBit) !== 0;
    this.setFlag(CARRY_FLAG, carry);
    this.setFlag(OVERFLOW_FLAG, overflow);
    this.updateSzpFlags(result, isWord ? 16 : 8);
  }

  private updateAdcFlags(a: number, b: number, result: number, isWord: boolean): void {
    const mask = isWord ? 0xffff : 0xff;
    const signBit = isWord ? 0x8000 : 0x80;
    const carry = (result & (mask + 1)) !== 0;
    const overflow = ((a ^ result) & (b ^ result) & signBit) !== 0;
    this.setFlag(CARRY_FLAG, carry);
    this.setFlag(OVERFLOW_FLAG, overflow);
    this.updateSzpFlags(result, isWord ? 16 : 8);
  }

  private updateSbbFlags(a: number, b: number, result: number, isWord: boolean): void {
    const mask = isWord ? 0xffff : 0xff;
    const signBit = isWord ? 0x8000 : 0x80;
    const carry = (result & (mask + 1)) !== 0;
    const overflow = ((a ^ b) & (a ^ result) & signBit) !== 0;
    this.setFlag(CARRY_FLAG, carry);
    this.setFlag(OVERFLOW_FLAG, overflow);
    this.updateSzpFlags(result, isWord ? 16 : 8);
  }

  private updateSubFlags(a: number, b: number, result: number, isWord: boolean): void {
    const mask = isWord ? 0xffff : 0xff;
    const signBit = isWord ? 0x8000 : 0x80;
    const carry = (result & (mask + 1)) !== 0;
    const overflow = ((a ^ b) & (a ^ result) & signBit) !== 0;
    this.setFlag(CARRY_FLAG, carry);
    this.setFlag(OVERFLOW_FLAG, overflow);
    this.updateSzpFlags(result, isWord ? 16 : 8);
  }

  run(instructionLimit: number): Cpu8086Result {
    if (!Number.isInteger(instructionLimit) || instructionLimit < 1) {
      throw new RangeError("Instruction limit must be a positive integer.");
    }

    let instructionsExecuted = 0;
    while (instructionsExecuted < instructionLimit && !this.halted) {
      this.step();
      instructionsExecuted += 1;
    }

    return {
      reason: this.halted ? "halted" : "instruction-limit",
      instructionsExecuted,
      cs: this.registers.cs,
      ip: this.registers.ip,
    };
  }

  private fetchByte(): number {
    const value = this.memory.readByte(this.registers.cs, this.registers.ip);
    this.registers.ip = (this.registers.ip + 1) & UINT16_MASK;
    return value;
  }

  private fetchWord(): number {
    const low = this.fetchByte();
    return low | (this.fetchByte() << 8);
  }

  private readRegister16(index: number): number {
    switch (index) {
      case 0:
        return this.registers.ax;
      case 1:
        return this.registers.cx;
      case 2:
        return this.registers.dx;
      case 3:
        return this.registers.bx;
      case 4:
        return this.registers.sp;
      case 5:
        return this.registers.bp;
      case 6:
        return this.registers.si;
      case 7:
        return this.registers.di;
      default:
        throw new RangeError("Invalid 8086 register index.");
    }
  }

  private writeRegister16(index: number, value: number): void {
    const normalized = value & UINT16_MASK;
    switch (index) {
      case 0:
        this.registers.ax = normalized;
        break;
      case 1:
        this.registers.cx = normalized;
        break;
      case 2:
        this.registers.dx = normalized;
        break;
      case 3:
        this.registers.bx = normalized;
        break;
      case 4:
        this.registers.sp = normalized;
        break;
      case 5:
        this.registers.bp = normalized;
        break;
      case 6:
        this.registers.si = normalized;
        break;
      case 7:
        this.registers.di = normalized;
        break;
      default:
        throw new RangeError("Invalid 8086 register index.");
    }
  }

  private readRegister8(index: number): number {
    const wordIndex = index & 0x03;
    const word = this.readRegister16(wordIndex);
    return index < 4 ? word & UINT8_MASK : word >>> 8;
  }

  private writeRegister8(index: number, value: number): void {
    const wordIndex = index & 0x03;
    const word = this.readRegister16(wordIndex);
    const normalized = value & UINT8_MASK;
    this.writeRegister16(
      wordIndex,
      index < 4
        ? (word & 0xff00) | normalized
        : (word & 0x00ff) | (normalized << 8),
    );
  }

  private readSegmentRegister(index: number): number {
    switch (index) {
      case 0:
        return this.registers.es;
      case 1:
        return this.registers.cs;
      case 2:
        return this.registers.ss;
      case 3:
        return this.registers.ds;
      default:
        throw new RangeError("Invalid 8086 segment register index.");
    }
  }

  private writeSegmentRegister(index: number, value: number): void {
    const normalized = value & UINT16_MASK;
    switch (index) {
      case 0:
        this.registers.es = normalized;
        break;
      case 1:
        throw new Error("MOV cannot load a value into CS.");
      case 2:
        this.registers.ss = normalized;
        break;
      case 3:
        this.registers.ds = normalized;
        break;
      default:
        throw new RangeError("Invalid 8086 segment register index.");
    }
  }

  private pushWord(value: number): void {
    this.registers.sp = (this.registers.sp - 2) & UINT16_MASK;
    this.memory.writeWord(this.registers.ss, this.registers.sp, value);
  }

  private popWord(): number {
    const value = this.memory.readWord(this.registers.ss, this.registers.sp);
    this.registers.sp = (this.registers.sp + 2) & UINT16_MASK;
    return value;
  }

  private setFlag(flag: number, enabled: boolean): void {
    this.registers.flags = enabled
      ? this.registers.flags | flag | RESERVED_FLAG
      : (this.registers.flags & ~flag) | RESERVED_FLAG;
  }

  private updateIncDecFlags(
    value: number,
    result: number,
    increment: boolean,
    width: 8 | 16 = 16,
  ): void {
    const updatedFlags =
      this.registers.flags &
      ~(PARITY_FLAG | AUXILIARY_FLAG | ZERO_FLAG | SIGN_FLAG | OVERFLOW_FLAG);
    const mask = width === 8 ? UINT8_MASK : UINT16_MASK;
    const signBit = width === 8 ? 0x80 : 0x8000;
    const lowByte = result & UINT8_MASK;
    let flags = updatedFlags | RESERVED_FLAG;

    if ((result & mask) === 0) {
      flags |= ZERO_FLAG;
    }
    if ((result & signBit) !== 0) {
      flags |= SIGN_FLAG;
    }
    if (this.hasEvenParity(lowByte)) {
      flags |= PARITY_FLAG;
    }
    if (increment ? (value & 0x0f) === 0x0f : (value & 0x0f) === 0) {
      flags |= AUXILIARY_FLAG;
    }
    if (increment ? value === (signBit - 1) : value === signBit) {
      flags |= OVERFLOW_FLAG;
    }

    this.registers.flags = flags;
  }

  private updateLogicFlags(result: number, width: 8 | 16): void {
    this.registers.flags &= ~(CARRY_FLAG | OVERFLOW_FLAG);
    this.updateSzpFlags(result, width);
  }

  private updateSzpFlags(result: number, width: 8 | 16): void {
    const mask = width === 8 ? UINT8_MASK : UINT16_MASK;
    const signBit = width === 8 ? 0x80 : 0x8000;
    let flags =
      this.registers.flags &
      ~(ZERO_FLAG | SIGN_FLAG | PARITY_FLAG);
    const normalized = result & mask;
    if (normalized === 0) {
      flags |= ZERO_FLAG;
    }
    if ((normalized & signBit) !== 0) {
      flags |= SIGN_FLAG;
    }
    if (this.hasEvenParity(normalized & UINT8_MASK)) {
      flags |= PARITY_FLAG;
    }
    this.registers.flags = flags | RESERVED_FLAG;
  }

  private hasEvenParity(value: number): boolean {
    let bits = value;
    let parity = 0;
    while (bits !== 0) {
      parity ^= bits & 1;
      bits >>>= 1;
    }
    return parity === 0;
  }

  private toSigned8(value: number): number {
    return value & 0x80 ? value - 0x100 : value;
  }

  private toSigned16(value: number): number {
    return value & 0x8000 ? value - 0x10000 : value;
  }
}

function validatePortByte(value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > UINT8_MASK) {
    throw new RangeError("I/O port reads must return an unsigned byte.");
  }
}

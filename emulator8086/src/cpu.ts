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

export type CpuInterruptHandler = (
  vector: number,
  registers: Cpu8086Registers,
  memory: RealModeMemory,
) => void;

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

  constructor(
    readonly memory: RealModeMemory,
    private readonly interruptHandler?: CpuInterruptHandler,
  ) {}

  step(): boolean {
    if (this.halted) {
      return true;
    }

    this.segmentOverride = null;
    this.repPrefix = false;
    this.repzPrefix = false;

    let opcode = this.fetchByte();

    // Handle prefixes
    while (true) {
      if (opcode === 0x26) { this.segmentOverride = 0; opcode = this.fetchByte(); continue; } // ES:
      if (opcode === 0x2e) { this.segmentOverride = 1; opcode = this.fetchByte(); continue; } // CS:
      if (opcode === 0x36) { this.segmentOverride = 2; opcode = this.fetchByte(); continue; } // SS:
      if (opcode === 0x3e) { this.segmentOverride = 3; opcode = this.fetchByte(); continue; } // DS:
      if (opcode === 0xf3) { this.repPrefix = true; opcode = this.fetchByte(); continue; }   // REP
      if (opcode === 0xf2) { this.repzPrefix = true; opcode = this.fetchByte(); continue; }  // REPNZ
      break;
    }

    const instructionCs = this.registers.cs;
    const instructionIp = (this.registers.ip - 1) & UINT16_MASK;

    if (opcode === 0x90) { return false; }
    if (opcode === 0xf4) { this.halted = true; return true; }
    if (opcode === 0xfa || opcode === 0xfb) { this.setFlag(INTERRUPT_FLAG, opcode === 0xfb); return false; }
    if (opcode === 0xfc || opcode === 0xfd) { this.setFlag(DIRECTION_FLAG, opcode === 0xfd); return false; }
    if (opcode === 0xf8) { this.setFlag(CARRY_FLAG, false); return false; }  // CLC
    if (opcode === 0xf9) { this.setFlag(CARRY_FLAG, true); return false; }   // STC
    if (opcode === 0xf5) { this.setFlag(CARRY_FLAG, !(this.registers.flags & CARRY_FLAG)); return false; } // CMC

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
    if (opcode === 0x31 || opcode === 0x33) {
      const modrm = this.fetchByte();
      if ((modrm & 0xc0) !== 0xc0) {
        throw new UnsupportedOpcodeError(opcode, instructionCs, instructionIp);
      }
      const reg = (modrm >>> 3) & 0x07;
      const rm = modrm & 0x07;
      const destination = opcode === 0x31 ? rm : reg;
      const source = opcode === 0x31 ? reg : rm;
      const result = this.readRegister16(destination) ^ this.readRegister16(source);
      this.writeRegister16(destination, result);
      this.updateLogicFlags(result, 16);
      return false;
    }
    if (opcode === 0x8e || opcode === 0x8c) {
      const modrm = this.fetchByte();
      if ((modrm & 0xc0) !== 0xc0) {
        throw new UnsupportedOpcodeError(opcode, instructionCs, instructionIp);
      }
      const segmentIndex = (modrm >>> 3) & 0x07;
      const registerIndex = modrm & 0x07;
      if (opcode === 0x8e) {
        this.writeSegmentRegister(segmentIndex, this.readRegister16(registerIndex));
      } else {
        this.writeRegister16(registerIndex, this.readSegmentRegister(segmentIndex));
      }
      return false;
    }
    if (opcode === 0xeb) {
      this.registers.ip = (this.registers.ip + this.toSigned8(this.fetchByte())) & UINT16_MASK;
      return false;
    }
    if (opcode === 0xe9) {
      this.registers.ip = (this.registers.ip + this.toSigned16(this.fetchWord())) & UINT16_MASK;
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
    if (opcode === 0xe2) {
      const displacement = this.toSigned8(this.fetchByte());
      this.registers.cx = (this.registers.cx - 1) & UINT16_MASK;
      if (this.registers.cx !== 0) {
        this.registers.ip = (this.registers.ip + displacement) & UINT16_MASK;
      }
      return false;
    }
    if (opcode === 0xcd) {
      const vector = this.fetchByte();
      if (!this.interruptHandler) {
        throw new Error(`Interrupt 0x${vector.toString(16).padStart(2, "0")} has no registered handler.`);
      }
      this.interruptHandler(vector, this.registers, this.memory);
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
      this.registers.ip = this.fetchWord();
      this.registers.cs = this.fetchWord();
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
      this.executeLdsLes(opcode);
      return false;
    }
    if (opcode === 0xf3 && this.repPrefix && this.peekByte() === 0xa4) {
      this.fetchByte(); // consume MOVSB
      this.executeRepMovsb();
      return false;
    }
    if (opcode === 0xa4) { // MOVSB
      this.executeMovsb();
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
    if ((opcode & 0xfc) === 0xd0 || (opcode & 0xfc) === 0xd2 || (opcode & 0xfc) === 0xc0 || (opcode & 0xfc) === 0xc1) {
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

    const ea = this.decodeModrm(mod, rm);
    if (isRegDest) {
      const val = isWord ? this.memory.readWord(ea.segment, ea.offset) : this.memory.readByte(ea.segment, ea.offset);
      this.writeRegister8Or16(reg, val, isWord);
    } else {
      const val = this.readRegister8Or16(reg, isWord);
      if (isWord) this.memory.writeWord(ea.segment, ea.offset, val); else this.memory.writeByte(ea.segment, ea.offset, val);
    }
  }

  private executeLdsLes(opcode: number): void {
    const modrm = this.fetchByte();
    const mod = (modrm >>> 6) & 0x03;
    const reg = (modrm >>> 3) & 0x07;
    const rm = modrm & 0x07;
    const ea = this.decodeModrm(mod, rm);
    const offset = this.memory.readWord(ea.segment, ea.offset);
    const segment = this.memory.readWord(ea.segment, (ea.offset + 2) & 0xffff);
    this.writeRegister16(reg, offset);
    if (opcode === 0xc4) this.registers.ds = segment; else this.registers.es = segment;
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
    const ea = this.decodeModrm(0, 7); // DS:BX+AL - simplified
    const addr = (this.registers.ds << 4) + this.registers.bx + al;
    const seg = addr >>> 4;
    const off = addr & 0xf;
    const val = this.memory.readByte(seg, off);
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
        result = regVal - memVal - c;
        if (isRegDest) { this.writeRegister8Or16(reg, result, isWord); this.updateSbbFlags(regVal, memVal, result, isWord); }
        else { this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateSbbFlags(memVal, regVal, result, isWord); }
        break;
      case 4: // AND
        result = regVal & memVal;
        if (isRegDest) { this.writeRegister8Or16(reg, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); }
        else { this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); }
        break;
      case 5: // SUB
        result = regVal - memVal;
        if (isRegDest) { this.writeRegister8Or16(reg, result, isWord); this.updateSubFlags(regVal, memVal, result, isWord); }
        else { this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateSubFlags(memVal, regVal, result, isWord); }
        break;
      case 6: // XOR
        result = regVal ^ memVal;
        if (isRegDest) { this.writeRegister8Or16(reg, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); }
        else { this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); }
        break;
      case 7: // CMP
        result = regVal - memVal;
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
      const ea = this.decodeModrm(mod, rm);
      const memVal = isWord ? this.memory.readWord(ea.segment, ea.offset) : this.memory.readByte(ea.segment, ea.offset);
      let result = 0;
      const carry = (this.registers.flags & CARRY_FLAG) !== 0;
      const c = carry ? 1 : 0;
      switch (aluOp) {
        case 0: result = memVal + imm; this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateAddFlags(memVal, imm, result, isWord); break;
        case 1: result = memVal | imm; this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); break;
        case 2: result = memVal + imm + c; this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateAdcFlags(memVal, imm, result, isWord); break;
        case 3: result = memVal - imm - c; this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateSbbFlags(memVal, imm, result, isWord); break;
        case 4: result = memVal & imm; this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); break;
        case 5: result = memVal - imm; this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateSubFlags(memVal, imm, result, isWord); break;
        case 6: result = memVal ^ imm; this.memory.writeWordOrByte(ea.segment, ea.offset, result, isWord); this.updateLogicFlags(result, isWord ? 16 : 8); break;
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
    const clCount = (opcode & 0xfc) === 0xd2 || (opcode & 0xfc) === 0xc1;
    const count = clCount ? this.registers.cx & 0x1f : 1; // Only low 5 bits of CL

    let val: number;
    let addr: { segment: number; offset: number } | null = null;
    if (mod === 3) {
      val = isWord ? this.readRegister16(rm) : this.readRegister8(rm);
    } else {
      addr = this.decodeModrm(mod, rm)!;
      val = isWord ? this.memory.readWord(addr.segment, addr.offset) : this.memory.readByte(addr.segment, addr.offset);
    }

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
    this.updateLogicFlags(result, isWord ? 16 : 8);
  }

  private decodeModrm(mod: number, rm: number): EffectiveAddress {
    let base = 0;
    let index = 0;
    let disp = 0;
    let segment = this.registers.ds;

    if (this.segmentOverride !== null) {
      segment = this.segmentOverride === 0 ? this.registers.es : this.segmentOverride === 1 ? this.registers.cs : this.segmentOverride === 2 ? this.registers.ss : this.registers.ds;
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
    this.updateLogicFlags(result, isWord ? 16 : 8);
  }

  private updateAdcFlags(a: number, b: number, result: number, isWord: boolean): void {
    const mask = isWord ? 0xffff : 0xff;
    const signBit = isWord ? 0x8000 : 0x80;
    const carry = (result & (mask + 1)) !== 0;
    const overflow = ((a ^ result) & (b ^ result) & signBit) !== 0;
    this.setFlag(CARRY_FLAG, carry);
    this.setFlag(OVERFLOW_FLAG, overflow);
    this.updateLogicFlags(result, isWord ? 16 : 8);
  }

  private updateSbbFlags(a: number, b: number, result: number, isWord: boolean): void {
    const mask = isWord ? 0xffff : 0xff;
    const signBit = isWord ? 0x8000 : 0x80;
    const carry = (result & (mask + 1)) !== 0;
    const overflow = ((a ^ b) & (a ^ result) & signBit) !== 0;
    this.setFlag(CARRY_FLAG, carry);
    this.setFlag(OVERFLOW_FLAG, overflow);
    this.updateLogicFlags(result, isWord ? 16 : 8);
  }

  private updateSubFlags(a: number, b: number, result: number, isWord: boolean): void {
    const mask = isWord ? 0xffff : 0xff;
    const signBit = isWord ? 0x8000 : 0x80;
    const carry = (result & (mask + 1)) !== 0;
    const overflow = ((a ^ b) & (a ^ result) & signBit) !== 0;
    this.setFlag(CARRY_FLAG, carry);
    this.setFlag(OVERFLOW_FLAG, overflow);
    this.updateLogicFlags(result, isWord ? 16 : 8);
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

  private updateIncDecFlags(value: number, result: number, increment: boolean): void {
    const updatedFlags =
      this.registers.flags &
      ~(PARITY_FLAG | AUXILIARY_FLAG | ZERO_FLAG | SIGN_FLAG | OVERFLOW_FLAG);
    const lowByte = result & UINT8_MASK;
    let flags = updatedFlags | RESERVED_FLAG;

    if (result === 0) {
      flags |= ZERO_FLAG;
    }
    if ((result & 0x8000) !== 0) {
      flags |= SIGN_FLAG;
    }
    if (this.hasEvenParity(lowByte)) {
      flags |= PARITY_FLAG;
    }
    if (increment ? (value & 0x0f) === 0x0f : (value & 0x0f) === 0) {
      flags |= AUXILIARY_FLAG;
    }
    if (
      increment
        ? value === 0x7fff
        : value === 0x8000
    ) {
      flags |= OVERFLOW_FLAG;
    }

    this.registers.flags = flags;
  }

  private updateLogicFlags(result: number, width: 8 | 16): void {
    const mask = width === 8 ? UINT8_MASK : UINT16_MASK;
    const signBit = width === 8 ? 0x80 : 0x8000;
    let flags =
      this.registers.flags &
      ~(CARRY_FLAG | OVERFLOW_FLAG | ZERO_FLAG | SIGN_FLAG | PARITY_FLAG);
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

import assert from "node:assert/strict";
import test from "node:test";
import {
  Cpu8086,
  CpuDivideError,
  RealModeMemory,
  UnsupportedInterruptError,
  UnsupportedOpcodeError,
} from "../dist/index.js";

function createCpu(code, interruptHandler) {
  const memory = new RealModeMemory();
  memory.loadPhysical(0x7c00, Uint8Array.from(code));
  const cpu = new Cpu8086(memory, interruptHandler);
  cpu.registers.cs = 0;
  cpu.registers.ip = 0x7c00;
  return cpu;
}

test("executes immediate register moves, byte moves, and halt", () => {
  const cpu = createCpu([0xb8, 0x34, 0x12, 0xb4, 0xab, 0xf4]);
  const result = cpu.run(10);

  assert.equal(result.reason, "halted");
  assert.equal(result.instructionsExecuted, 3);
  assert.equal(cpu.registers.ax, 0xab34);
});

test("supports a bounded instruction run and signed relative branches", () => {
  const cpu = createCpu([0xb9, 0x03, 0x00, 0xe2, 0xfe]);
  const first = cpu.run(2);
  const cxAfterFirst = cpu.registers.cx;
  const second = cpu.run(1);

  assert.equal(first.reason, "instruction-limit");
  assert.equal(cxAfterFirst, 2);
  assert.equal(second.reason, "instruction-limit");
  assert.equal(cpu.registers.cx, 1);
  assert.equal(cpu.registers.ip, 0x7c03);
});

test("short and near unconditional jumps are relative to the end of the instruction", () => {
  const shortJump = createCpu([0xeb, 0x02, 0xf4, 0x90, 0xf4]);
  shortJump.step();
  assert.equal(shortJump.registers.ip, 0x7c04);

  const nearJump = createCpu([0xe9, 0x02, 0x00, 0xf4, 0x90, 0xf4]);
  nearJump.step();
  assert.equal(nearJump.registers.ip, 0x7c05);
});

test("near CALL pushes the post-instruction return IP for RET", () => {
  const cpu = createCpu([0xe8, 0x01, 0x00, 0xf4, 0x40, 0xc3]);
  cpu.registers.ss = 0x1000;
  cpu.registers.sp = 0x100;
  const result = cpu.run(10);

  assert.equal(result.reason, "halted");
  assert.equal(cpu.registers.ax, 1);
  assert.equal(cpu.registers.sp, 0x100);
  assert.equal(cpu.registers.ip, 0x7c04);
});

test("far RET with immediate pops CS/IP and discards stack bytes", () => {
  const cpu = createCpu([0xca, 0x04, 0x00]);
  cpu.registers.ss = 0x1000;
  cpu.registers.sp = 0x0100;
  cpu.memory.writeWord(0x1000, 0x0100, 0x1234);
  cpu.memory.writeWord(0x1000, 0x0102, 0x2000);
  cpu.step();
  assert.equal(cpu.registers.cs, 0x2000);
  assert.equal(cpu.registers.ip, 0x1234);
  assert.equal(cpu.registers.sp, 0x0108);
});

test("JCXZ jumps only when CX is zero", () => {
  const cpu = createCpu([0xe3, 0x02, 0x90, 0xf4, 0xb8, 0x34, 0x12]);
  cpu.registers.cx = 0;
  cpu.step();
  assert.equal(cpu.registers.ip, 0x7c04);

  const noJump = createCpu([0xe3, 0x02, 0xf4]);
  noJump.registers.cx = 1;
  noJump.step();
  assert.equal(noJump.registers.ip, 0x7c02);
});

test("LOOPE and LOOPNE decrement CX and test the zero flag", () => {
  const loopne = createCpu([0xe0, 0x02, 0xf4, 0x90, 0xf4]);
  loopne.registers.cx = 2;
  loopne.step();
  assert.equal(loopne.registers.cx, 1);
  assert.equal(loopne.registers.ip, 0x7c04);

  const notZeroJump = createCpu([0xe0, 0x02, 0xf4, 0x90, 0xf4]);
  notZeroJump.registers.cx = 2;
  notZeroJump.registers.flags = 0x0040;
  notZeroJump.step();
  assert.equal(notZeroJump.registers.ip, 0x7c02);

  const loope = createCpu([0xe1, 0x02, 0xf4, 0x90, 0xf4]);
  loope.registers.cx = 2;
  loope.registers.flags = 0x0040;
  loope.step();
  assert.equal(loope.registers.ip, 0x7c04);
});

test("far JMP consumes offset and segment before replacing CS:IP", () => {
  const cpu = createCpu([0xea, 0x05, 0x00, 0x34, 0x12, 0xf4]);
  cpu.step();
  assert.equal(cpu.registers.cs, 0x1234);
  assert.equal(cpu.registers.ip, 0x0005);
});

test("MOV immediate supports 8086 register and memory destinations", () => {
  const cpu = createCpu([
    0xc6, 0xc0, 0x7f,
    0xc7, 0xc3, 0x34, 0x12,
    0xc6, 0x06, 0x00, 0x80, 0xa5,
    0xc7, 0x06, 0x02, 0x80, 0x78, 0x56,
    0xc7, 0x46, 0xfe, 0xbc, 0x9a,
    0xc7, 0x87, 0x02, 0x00, 0x34, 0x12,
    0xf4,
  ]);

  cpu.step();
  assert.equal(cpu.registers.ax & 0xff, 0x7f);
  cpu.step();
  assert.equal(cpu.registers.bx, 0x1234);
  cpu.step();
  assert.equal(cpu.memory.readByte(0, 0x8000), 0xa5);
  cpu.step();
  assert.equal(cpu.memory.readWord(0, 0x8002), 0x5678);
  cpu.registers.ss = 0x1000;
  cpu.registers.bp = 0x0100;
  cpu.step();
  assert.equal(cpu.memory.readWord(0x1000, 0x00fe), 0x9abc);
  cpu.registers.bx = 0x0200;
  cpu.step();
  assert.equal(cpu.memory.readWord(0, 0x0202), 0x1234);
});

test("MOV immediate rejects invalid opcode extensions with the original address", () => {
  const cpu = createCpu([0xc6, 0xc8, 0x01]);
  assert.throws(
    () => cpu.step(),
    (error) =>
      error instanceof UnsupportedOpcodeError &&
      error.opcode === 0xc6 &&
      error.cs === 0 &&
      error.ip === 0x7c00,
  );

  const invalidWord = createCpu([0xc7, 0xf8, 0x34, 0x12]); // C7 /7 is reserved
  assert.throws(
    () => invalidWord.step(),
    (error) =>
      error instanceof UnsupportedOpcodeError &&
      error.opcode === 0xc7 &&
      error.cs === 0 &&
      error.ip === 0x7c00,
  );
});

test("MOV accumulator to and from absolute memory honors segment overrides", () => {
  const cpu = createCpu([
    0xa0, 0x00, 0x80,
    0xa1, 0x02, 0x80,
    0xa2, 0x04, 0x80,
    0xa3, 0x06, 0x80,
    0x26, 0xa0, 0x08, 0x80,
  ]);
  cpu.memory.writeByte(0, 0x8000, 0x12);
  cpu.memory.writeWord(0, 0x8002, 0x3456);
  cpu.memory.writeByte(0, 0x8008, 0x78);
  cpu.memory.writeByte(0x1000, 0x8008, 0x9a);
  cpu.registers.es = 0x1000;

  cpu.step();
  assert.equal(cpu.registers.ax & 0xff, 0x12);
  cpu.step();
  assert.equal(cpu.registers.ax, 0x3456);
  cpu.step();
  assert.equal(cpu.memory.readByte(0, 0x8004), 0x56);
  cpu.step();
  assert.equal(cpu.memory.readWord(0, 0x8006), 0x3456);
  cpu.step();
  assert.equal(cpu.registers.ax & 0xff, 0x9a);
});

test("SUB memory by register uses destination-minus-source arithmetic", () => {
  const cpu = createCpu([0x29, 0x06, 0x93, 0x00]); // SUB word CS:[0093], AX
  cpu.registers.ax = 18;
  cpu.memory.writeWord(cpu.registers.cs, 0x0093, 16);
  cpu.step();
  assert.equal(cpu.memory.readWord(cpu.registers.cs, 0x0093), 0xfffe);
  assert.equal(cpu.registers.flags & 0x0040, 0);
  assert.equal(cpu.registers.flags & 0x0001, 0x0001);
});

test("8086 group-3 multiplication and signed division update the correct registers", () => {
  const multiply = createCpu([0xf7, 0xe3]);
  multiply.registers.ax = 0x1234;
  multiply.registers.bx = 2;
  multiply.step();
  assert.equal(multiply.registers.ax, 0x2468);
  assert.equal(multiply.registers.dx, 0);
  assert.equal(multiply.registers.flags & 0x0801, 0);

  const divide = createCpu([0xf7, 0xfb]);
  divide.registers.ax = 0xfff9;
  divide.registers.dx = 0xffff;
  divide.registers.bx = 3;
  divide.step();
  assert.equal(divide.registers.ax, 0xfffe);
  assert.equal(divide.registers.dx, 0xffff);
});

test("8086 group-3 divide raises a typed error for zero divisors and overflow", () => {
  const zeroDivisor = createCpu([0xf7, 0xf3]);
  zeroDivisor.registers.bx = 0;
  assert.throws(() => zeroDivisor.step(), CpuDivideError);

  const overflow = createCpu([0xf6, 0xf3]);
  overflow.registers.ax = 0x0100;
  overflow.registers.bx = 1;
  assert.throws(() => overflow.step(), CpuDivideError);
});

test("8086 arithmetic register-register forms do not decode a register as memory", () => {
  const cpu = createCpu([
    0x03, 0xc3,
    0x01, 0xc3,
    0xf4,
  ]);
  cpu.registers.ax = 5;
  cpu.registers.bx = 6;

  cpu.step();
  assert.equal(cpu.registers.ax, 11);
  cpu.step();
  assert.equal(cpu.registers.bx, 17);
});

test("XOR ModRM register-memory form updates the register and logic flags", () => {
  const cpu = createCpu([0x33, 0x1e, 0x00, 0x80]); // XOR BX,[8000]
  cpu.registers.bx = 0x1234;
  cpu.memory.writeWord(0, 0x8000, 0x00ff);
  cpu.step();

  assert.equal(cpu.registers.bx, 0x12cb);
  assert.equal(cpu.registers.flags & 0x0040, 0);
  assert.equal(cpu.registers.flags & 0x0001, 0);
});

test("MOV ModRM register-register forms support byte and word widths", () => {
  const cpu = createCpu([
    0x8b, 0xc3, // MOV AX,BX
    0x89, 0xc3, // MOV BX,AX
    0x8a, 0xca, // MOV CL,DL
    0x88, 0xdc, // MOV AH,BL
  ]);
  cpu.registers.ax = 0;
  cpu.registers.bx = 0x1234;
  cpu.registers.cx = 0;
  cpu.registers.dx = 0x00ab;

  cpu.step();
  assert.equal(cpu.registers.ax, 0x1234);
  cpu.step();
  assert.equal(cpu.registers.bx, 0x1234);
  cpu.step();
  assert.equal(cpu.registers.cx & 0xff, 0xab);
  cpu.registers.bx = 0x0034;
  cpu.step();
  assert.equal(cpu.registers.ax >>> 8, 0x34);
});

test("XCHG AX with a general register uses the 8086 single-byte form", () => {
  const cpu = createCpu([0x91, 0x97]); // XCHG AX,CX; XCHG AX,DI
  cpu.registers.ax = 0x1234;
  cpu.registers.cx = 0xabcd;
  cpu.registers.di = 0x5678;
  cpu.step();
  assert.equal(cpu.registers.ax, 0xabcd);
  assert.equal(cpu.registers.cx, 0x1234);
  cpu.step();
  assert.equal(cpu.registers.ax, 0x5678);
  assert.equal(cpu.registers.di, 0xabcd);
});

test("CBW and CWD sign-extend the accumulator into the expected registers", () => {
  const cpu = createCpu([0x98, 0x99]);
  cpu.registers.ax = 0x0080;
  cpu.step();
  assert.equal(cpu.registers.ax, 0xff80);
  cpu.step();
  assert.equal(cpu.registers.dx, 0xffff);

  const positive = createCpu([0x99]);
  positive.registers.ax = 0x7fff;
  positive.step();
  assert.equal(positive.registers.dx, 0);
});

test("IN/OUT immediate and DX forms use an isolated deterministic port bus", () => {
  const cpu = createCpu([0xe7, 0x09, 0xe5, 0x09, 0xef, 0xed, 0xe6, 0x80, 0xe4, 0x80]);
  cpu.registers.ax = 0x1234;
  cpu.step(); // OUT 09h,AX
  cpu.registers.ax = 0;
  cpu.step(); // IN AX,09h
  assert.equal(cpu.registers.ax, 0x1234);

  cpu.registers.dx = 0xffff;
  cpu.registers.ax = 0xabcd;
  cpu.step(); // OUT DX,AX, high byte wraps to port 0000h
  cpu.registers.ax = 0;
  cpu.step(); // IN AX,DX
  assert.equal(cpu.registers.ax, 0xabcd);

  cpu.registers.ax = 0x005a;
  cpu.step(); // OUT 80h,AL
  cpu.registers.ax = 0;
  cpu.step(); // IN AL,80h
  assert.equal(cpu.registers.ax & 0xff, 0x5a);
});

test("REP INS/OUTS transfer port words one element per bounded CPU step", () => {
  const input = createCpu([0xe7, 0x44, 0xf3, 0x6d]); // OUT 44h,AX; REP INSW
  input.registers.ax = 0x1234;
  input.registers.dx = 0x44;
  input.registers.es = 0x2000;
  input.registers.di = 0x10;
  input.registers.cx = 2;
  input.step();
  input.step();
  assert.equal(input.registers.cx, 1);
  assert.equal(input.registers.ip, 0x7c02);
  input.step();
  assert.equal(input.registers.cx, 0);
  assert.equal(input.registers.ip, 0x7c04);
  assert.equal(input.memory.readWord(0x2000, 0x10), 0x1234);
  assert.equal(input.memory.readWord(0x2000, 0x12), 0x1234);

  const output = createCpu([0xf3, 0x6f, 0xed]); // REP OUTSW; IN AX,DX
  output.registers.dx = 0x44;
  output.registers.ds = 0x1000;
  output.registers.si = 0x20;
  output.registers.cx = 1;
  output.memory.writeWord(0x1000, 0x20, 0xbeef);
  output.step();
  output.step();
  assert.equal(output.registers.ax, 0xbeef);
});

test("MOV segment registers supports register and memory operands", () => {
  const cpu = createCpu([
    0x8c, 0x06, 0x00, 0x80, // MOV [8000],ES
    0x8e, 0x1e, 0x02, 0x80, // MOV DS,[8002]
  ]);
  cpu.registers.es = 0x1234;
  cpu.memory.writeWord(0, 0x8002, 0x3456);

  cpu.step();
  assert.equal(cpu.memory.readWord(0, 0x8000), 0x1234);
  cpu.step();
  assert.equal(cpu.registers.ds, 0x3456);

  const invalid = createCpu([0x8e, 0xc8]); // MOV CS,AX is not valid
  assert.throws(
    () => invalid.step(),
    (error) => error instanceof UnsupportedOpcodeError && error.opcode === 0x8e,
  );
});

test("LEA returns the effective offset without reading memory", () => {
  const cpu = createCpu([0x8d, 0x0e, 0x00, 0x80, 0x8d, 0x5e, 0x02]);
  cpu.registers.bp = 0x100;
  cpu.step();
  assert.equal(cpu.registers.cx, 0x8000);
  cpu.step();
  assert.equal(cpu.registers.bx, 0x102);

  const invalid = createCpu([0x8d, 0xc0]);
  assert.throws(
    () => invalid.step(),
    (error) => error instanceof UnsupportedOpcodeError && error.opcode === 0x8d,
  );
});

test("shift-by-CL and shift-by-immediate use their encoded counts", () => {
  const cpu = createCpu([
    0xb8, 0x80, 0x02, // MOV AX,0280h
    0xb1, 0x06,       // MOV CL,6
    0xd3, 0xe0,       // SHL AX,CL
    0xc1, 0xe0, 0x01, // SHL AX,1
  ]);
  cpu.run(3);
  assert.equal(cpu.registers.ax, 0xa000);
  cpu.step();
  assert.equal(cpu.registers.ax, 0x4000);
  assert.equal(cpu.registers.flags & 0x0001, 0x0001);

  const zeroCount = createCpu([0xd3, 0xe0]);
  zeroCount.registers.ax = 0x1234;
  zeroCount.registers.cx = 0;
  zeroCount.registers.flags = 0x0843;
  zeroCount.step();
  assert.equal(zeroCount.registers.ax, 0x1234);
  assert.equal(zeroCount.registers.flags, 0x0843);
});

test("LES loads ES and LDS loads DS from the far pointer order", () => {
  const cpu = createCpu([
    0xc4, 0x06, 0x00, 0x80,
    0xc5, 0x1e, 0x04, 0x80,
  ]);
  cpu.memory.writeWord(0, 0x8000, 0x1234);
  cpu.memory.writeWord(0, 0x8002, 0x2000);
  cpu.memory.writeWord(0, 0x8004, 0x5678);
  cpu.memory.writeWord(0, 0x8006, 0x3000);

  cpu.step();
  assert.equal(cpu.registers.ax, 0x1234);
  assert.equal(cpu.registers.es, 0x2000);
  cpu.step();
  assert.equal(cpu.registers.bx, 0x5678);
  assert.equal(cpu.registers.ds, 0x3000);
});

test("BP-based ModRM memory operands default to SS while direct addresses default to DS", () => {
  const cpu = createCpu([
    0x8b, 0x46, 0x00, // MOV AX,[BP]
    0x8b, 0x06, 0x00, 0x80, // MOV AX,[8000]
  ]);
  cpu.registers.ds = 0x1000;
  cpu.registers.ss = 0x2000;
  cpu.registers.bp = 0x20;
  cpu.memory.writeWord(0x1000, 0x20, 0x1111);
  cpu.memory.writeWord(0x2000, 0x20, 0x2222);
  cpu.memory.writeWord(0x1000, 0x8000, 0x3333);

  cpu.step();
  assert.equal(cpu.registers.ax, 0x2222);
  cpu.step();
  assert.equal(cpu.registers.ax, 0x3333);
});

test("arithmetic flags preserve carry and overflow after SZP calculation", () => {
  const add = createCpu([0x01, 0xd8]); // ADD AX,BX
  add.registers.ax = 0xffff;
  add.registers.bx = 1;
  add.step();
  assert.equal(add.registers.ax, 0);
  assert.equal(add.registers.flags & 0x0001, 0x0001);
  assert.equal(add.registers.flags & 0x0040, 0x0040);

  const compare = createCpu([0x3b, 0x16, 0x18, 0x7c]); // CMP DX,[7c18]
  compare.registers.dx = 0;
  compare.memory.writeWord(0, 0x7c18, 18);
  compare.step();
  assert.equal(compare.registers.flags & 0x0001, 0x0001);
  assert.equal(compare.registers.flags & 0x0040, 0);
});

test("group-1 memory immediates decode displacement before immediate bytes", () => {
  const bootSignatureCompare = createCpu([0x80, 0x3e, 0x26, 0x7c, 0x29]);
  bootSignatureCompare.memory.writeByte(0, 0x7c26, 0x29);
  bootSignatureCompare.step();
  assert.equal(bootSignatureCompare.registers.flags & 0x0040, 0x0040);
  assert.equal(bootSignatureCompare.registers.flags & 0x0001, 0);

  const byteDisplacement = createCpu([0x83, 0x46, 0xfe, 0x01]); // ADD word [BP-2],+1
  byteDisplacement.registers.ss = 0x1000;
  byteDisplacement.registers.bp = 0x0100;
  byteDisplacement.memory.writeWord(0x1000, 0x00fe, 0x0020);
  byteDisplacement.step();
  assert.equal(byteDisplacement.memory.readWord(0x1000, 0x00fe), 0x0021);

  const wordDisplacement = createCpu([0x81, 0x87, 0x02, 0x00, 0x34, 0x12]); // ADD word [BX+2],1234h
  wordDisplacement.registers.bx = 0x0200;
  wordDisplacement.memory.writeWord(0, 0x0202, 1);
  wordDisplacement.step();
  assert.equal(wordDisplacement.memory.readWord(0, 0x0202), 0x1235);
});

test("accumulator ALU immediates consume imm without a ModRM byte", () => {
  const addAx = createCpu([0x05, 0x01, 0x00, 0xf4]);
  addAx.registers.ax = 0x21;
  addAx.step();
  assert.equal(addAx.registers.ax, 0x22);
  assert.equal(addAx.registers.ip, 0x7c03);

  const cmpAx = createCpu([0x3d, 0xf6, 0x0f]);
  cmpAx.registers.ax = 0x0b1f;
  cmpAx.step();
  assert.equal(cmpAx.registers.ax, 0x0b1f);
  assert.equal(cmpAx.registers.flags & 0x0001, 0x0001);
  assert.equal(cmpAx.registers.ip, 0x7c03);

  const andAl = createCpu([0x24, 0x0f]);
  andAl.registers.ax = 0x00ff;
  andAl.step();
  assert.equal(andAl.registers.ax & 0xff, 0x0f);
  assert.equal(andAl.registers.ip, 0x7c02);
});

test("TEST accumulator with an immediate sets logic flags without changing AX", () => {
  const cpu = createCpu([0xa9, 0x01, 0x00, 0xa8, 0x0c]);
  cpu.registers.ax = 0x0031;
  cpu.step();
  assert.equal(cpu.registers.ax, 0x0031);
  assert.equal(cpu.registers.flags & 0x0040, 0);
  cpu.step();
  assert.equal(cpu.registers.ax & 0xff, 0x31);
  assert.equal(cpu.registers.flags & 0x0040, 0x0040);
});

test("byte INC/DEC group preserves carry and updates 8-bit overflow flags", () => {
  const increment = createCpu([0xfe, 0xc0]); // INC AL
  increment.registers.ax = 0x00ff;
  increment.registers.flags = 0x0003;
  increment.step();
  assert.equal(increment.registers.ax & 0xff, 0);
  assert.equal(increment.registers.flags & 0x0001, 1);
  assert.equal(increment.registers.flags & 0x0040, 0x0040);

  const decrement = createCpu([0xfe, 0xc8]); // DEC AL
  decrement.registers.ax = 0x0080;
  decrement.registers.flags = 0x0003;
  decrement.step();
  assert.equal(decrement.registers.ax & 0xff, 0x7f);
  assert.equal(decrement.registers.flags & 0x0001, 1);
  assert.equal(decrement.registers.flags & 0x0800, 0x0800);
});

test("group-5 supports register INC/DEC, indirect near CALL/JMP, and PUSH", () => {
  const cpu = createCpu([
    0xff, 0xc0, // INC AX
    0xff, 0xc8, // DEC AX
    0xff, 0xf0, // PUSH AX
  ]);
  cpu.registers.ax = 0x1234;
  cpu.registers.ss = 0x1000;
  cpu.registers.sp = 0x100;
  cpu.step();
  assert.equal(cpu.registers.ax, 0x1235);
  cpu.step();
  assert.equal(cpu.registers.ax, 0x1234);
  cpu.step();
  assert.equal(cpu.memory.readWord(0x1000, 0xfe), 0x1234);

  const call = createCpu([0xb8, 0x06, 0x7c, 0xff, 0xd0, 0xf4, 0x40, 0xc3]);
  call.registers.ss = 0x1000;
  call.registers.sp = 0x100;
  const result = call.run(10);
  assert.equal(result.reason, "halted");
  assert.equal(call.registers.ax, 0x7c07);
  assert.equal(call.registers.sp, 0x100);
});

test("LODS and STOS move byte and word values through the DOS data segments", () => {
  const cpu = createCpu([0xac, 0xaa, 0xad, 0xab]);
  cpu.registers.ds = 0x1000;
  cpu.registers.es = 0x2000;
  cpu.registers.si = 0x20;
  cpu.registers.di = 0x30;
  cpu.memory.writeByte(0x1000, 0x20, 0x34);
  cpu.memory.writeWord(0x1000, 0x21, 0x5678);

  cpu.step();
  assert.equal(cpu.registers.ax & 0xff, 0x34);
  cpu.step();
  assert.equal(cpu.memory.readByte(0x2000, 0x30), 0x34);
  cpu.step();
  assert.equal(cpu.registers.ax, 0x5678);
  cpu.step();
  assert.equal(cpu.memory.readWord(0x2000, 0x31), 0x5678);
});

test("XLAT reads the translation byte through DS:BX plus AL", () => {
  const cpu = createCpu([0xd7]);
  cpu.registers.ds = 0x1000;
  cpu.registers.bx = 0x0020;
  cpu.registers.ax = 0x0300;
  cpu.memory.writeByte(0x1000, 0x0020, 0x7a);
  cpu.step();
  assert.equal(cpu.registers.ax, 0x037a);
});

test("XLAT honors a segment override prefix", () => {
  const cpu = createCpu([0x26, 0xd7]);
  cpu.registers.ds = 0x1000;
  cpu.registers.es = 0x2000;
  cpu.registers.bx = 0x0030;
  cpu.registers.ax = 0x0000;
  cpu.memory.writeByte(0x2000, 0x0030, 0x55);
  cpu.memory.writeByte(0x1000, 0x0030, 0xaa);
  cpu.step();
  assert.equal(cpu.registers.ax, 0x0055);
});

test("REP MOVSB is bounded one element per CPU step and updates CX", () => {
  const cpu = createCpu([0xf3, 0xa4]);
  cpu.registers.ds = 0x1000;
  cpu.registers.es = 0x2000;
  cpu.registers.si = 0x10;
  cpu.registers.di = 0x20;
  cpu.registers.cx = 3;
  cpu.memory.writeByte(0x1000, 0x10, 0x11);
  cpu.memory.writeByte(0x1000, 0x11, 0x22);
  cpu.memory.writeByte(0x1000, 0x12, 0x33);

  const first = cpu.run(1);
  assert.equal(first.reason, "instruction-limit");
  assert.equal(cpu.registers.cx, 2);
  assert.equal(cpu.registers.ip, 0x7c00);
  assert.equal(cpu.memory.readByte(0x2000, 0x20), 0x11);
  cpu.run(2);
  assert.equal(cpu.registers.cx, 0);
  assert.equal(cpu.registers.ip, 0x7c02);
  assert.equal(cpu.memory.readByte(0x2000, 0x22), 0x33);
});

test("REPE CMPSB and REPNE SCASB stop when their zero condition changes", () => {
  const compare = createCpu([0xf3, 0xa6]);
  compare.registers.ds = 0x1000;
  compare.registers.es = 0x2000;
  compare.registers.si = 0x10;
  compare.registers.di = 0x20;
  compare.registers.cx = 3;
  [0x11, 0x22, 0x33].forEach((value, index) => {
    compare.memory.writeByte(0x1000, 0x10 + index, value);
  });
  [0x11, 0x99, 0x33].forEach((value, index) => {
    compare.memory.writeByte(0x2000, 0x20 + index, value);
  });
  compare.step();
  assert.equal(compare.registers.cx, 2);
  assert.equal(compare.registers.ip, 0x7c00);
  compare.step();
  assert.equal(compare.registers.cx, 1);
  assert.equal(compare.registers.ip, 0x7c02);
  assert.equal(compare.registers.flags & 0x0040, 0);

  const scan = createCpu([0xf2, 0xae]);
  scan.registers.es = 0x2000;
  scan.registers.di = 0x20;
  scan.registers.cx = 3;
  scan.registers.ax = 0x55;
  [0x11, 0x55, 0x33].forEach((value, index) => {
    scan.memory.writeByte(0x2000, 0x20 + index, value);
  });
  scan.step();
  assert.equal(scan.registers.cx, 2);
  assert.equal(scan.registers.ip, 0x7c00);
  scan.step();
  assert.equal(scan.registers.cx, 1);
  assert.equal(scan.registers.ip, 0x7c02);
  assert.equal(scan.registers.flags & 0x0040, 0x0040);
});

test("pushes and pops words through SS:SP", () => {
  const cpu = createCpu([0xb8, 0x78, 0x56, 0x50, 0x5b, 0xf4]);
  cpu.registers.ss = 0x1000;
  cpu.registers.sp = 0x100;

  cpu.run(10);

  assert.equal(cpu.registers.bx, 0x5678);
  assert.equal(cpu.registers.sp, 0x100);
});

test("POP r/m16 handles register and direct-memory operands", () => {
  const cpu = createCpu([0x8f, 0xc3, 0x8f, 0x06, 0x00, 0x80]);
  cpu.registers.ss = 0x1000;
  cpu.registers.sp = 0x100;
  cpu.memory.writeWord(0x1000, 0x100, 0x1234);
  cpu.memory.writeWord(0x1000, 0x102, 0x5678);

  cpu.step();
  assert.equal(cpu.registers.bx, 0x1234);
  cpu.step();
  assert.equal(cpu.memory.readWord(0, 0x8000), 0x5678);
  assert.equal(cpu.registers.sp, 0x104);
});

test("increments update arithmetic flags without changing carry", () => {
  const cpu = createCpu([0x40, 0xf4]);
  cpu.registers.ax = 0x7fff;
  cpu.registers.flags = 0x0003;

  cpu.run(10);

  assert.equal(cpu.registers.ax, 0x8000);
  assert.equal(cpu.registers.flags & 0x0001, 0x0001);
  assert.equal(cpu.registers.flags & 0x0800, 0x0800);
  assert.equal(cpu.registers.flags & 0x0080, 0x0080);
});

test("supports register XOR, segment moves, and segment stack operations", () => {
  const cpu = createCpu([
    0xb8, 0x00, 0x10,
    0x8e, 0xd0,
    0x16, 0x07,
    0xb8, 0x34, 0x12,
    0x33, 0xc0,
    0xf4,
  ]);
  cpu.run(10);

  assert.equal(cpu.registers.ss, 0x1000);
  assert.equal(cpu.registers.es, 0x1000);
  assert.equal(cpu.registers.ax, 0);
  assert.equal(cpu.registers.flags & 0x0040, 0x0040);
});

test("dispatches software interrupts to the injected host boundary", () => {
  const seen = [];
  const cpu = createCpu(
    [0xcd, 0x13, 0xf4],
    (vector, registers) => {
      seen.push(vector);
      registers.ax = 0x1234;
    },
  );

  cpu.run(10);

  assert.deepEqual(seen, [0x13]);
  assert.equal(cpu.registers.ax, 0x1234);
});

test("unhandled software interrupts enter the IVT and IRET restores state", () => {
  const memory = new RealModeMemory();
  memory.loadPhysical(0x7c00, Uint8Array.from([0xcd, 0x21, 0xf4]));
  memory.loadPhysical(0x0200, Uint8Array.from([0xb8, 0x34, 0x12, 0xcf]));
  memory.writeWord(0, 0x21 * 4, 0x0200);
  memory.writeWord(0, 0x21 * 4 + 2, 0);
  const cpu = new Cpu8086(memory);
  cpu.registers.cs = 0;
  cpu.registers.ip = 0x7c00;
  cpu.registers.ss = 0x1000;
  cpu.registers.sp = 0x0100;
  cpu.registers.flags = 0x0302;

  const result = cpu.run(10);
  assert.equal(result.reason, "halted");
  assert.equal(cpu.registers.ax, 0x1234);
  assert.equal(cpu.registers.cs, 0);
  assert.equal(cpu.registers.ip, 0x7c03);
  assert.equal(cpu.registers.sp, 0x0100);
  assert.equal(cpu.registers.flags, 0x0302);
});

test("hardware interrupts are raised deterministically every N instructions", () => {
  const delivered = [];
  const cpu = createCpu([0x90, 0x90, 0x90, 0x90, 0x90, 0x90, 0xf4], (vector) => delivered.push(vector));
  cpu.registers.flags |= 0x0200;
  cpu.setHardwareInterrupt(7, 3);
  const result = cpu.run(10);
  assert.equal(result.reason, "halted");
  assert.deepEqual(delivered, [7, 7]);
});

test("timer and keyboard interrupts can be scheduled independently", () => {
  const delivered = [];
  const cpu = createCpu([0x90, 0x90, 0x90, 0x90, 0x90, 0x90, 0x90, 0x90, 0x90, 0x90, 0xf4], (vector) => delivered.push(vector));
  cpu.registers.flags |= 0x0200;
  cpu.setHardwareInterrupt(8, 3);
  cpu.setKeyboardInterrupt(5);
  const result = cpu.run(30);
  assert.equal(result.reason, "halted");
  assert.ok(delivered.includes(8));
  assert.ok(delivered.includes(9));
  assert.ok(delivered.indexOf(9) > delivered.indexOf(8));
});

test("virtual hardware interrupts remain pending while the 8086 interrupt flag is cleared", () => {
  const delivered = [];
  const cpu = createCpu([0xfa, 0x90, 0xfb, 0x90, 0xf4], (vector) => delivered.push(vector));
  cpu.setHardwareInterrupt(8, 1);
  const result = cpu.run(10);
  assert.equal(result.reason, "halted");
  assert.equal(delivered.length >= 1, true);
});

test("hardware interrupts are not delivered while the interrupt flag is cleared", () => {
  const delivered = [];
  const cpu = createCpu([0xfa, 0x90, 0x90, 0xf4], (vector) => delivered.push(vector));
  cpu.setHardwareInterrupt(8, 1);
  const result = cpu.run(10);
  assert.equal(result.reason, "halted");
  assert.deepEqual(delivered, []);
});

test("unhandled interrupts with an empty IVT vector fail explicitly", () => {
  const cpu = createCpu([0xcd, 0x21]);
  assert.throws(
    () => cpu.step(),
    (error) => error instanceof UnsupportedInterruptError && error.interruptNumber === 0x21,
  );
});

test("reports unsupported opcodes with the original code location", () => {
  const cpu = createCpu([0xff, 0xf8]); // Reserved group-5 /7 extension

  assert.throws(
    () => cpu.step(),
    (error) =>
      error instanceof UnsupportedOpcodeError &&
      error.opcode === 0xff &&
      error.cs === 0 &&
      error.ip === 0x7c00,
  );
});

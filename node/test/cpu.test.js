import assert from "node:assert/strict";
import { test } from "node:test";

import { GasMeter } from "../dist/gas-meter.js";
import {
  DosCpu,
  CpuDivideError,
  InstructionLimitError,
  UnsupportedInterruptError,
  UnsupportedOpcodeError,
} from "../dist/cpu.js";
import { RealModeMemory } from "../dist/memory.js";

test("CPU executes MOV immediate, NOP, and HLT deterministically", () => {
  const memory = new RealModeMemory();
  memory.writeByte(0x100, 0xb8);
  memory.writeByte(0x101, 0x34);
  memory.writeByte(0x102, 0x12);
  memory.writeByte(0x103, 0x90);
  memory.writeByte(0x104, 0xf4);

  const cpu = new DosCpu(memory, new GasMeter(3n), {
    registers: { cs: 0, ip: 0x100 },
  });

  assert.equal(cpu.run(), 3);
  assert.equal(cpu.registers.ax, 0x1234);
  assert.equal(cpu.registers.ip, 0x105);
  assert.equal(cpu.halted, true);
});

test("INT invokes the registered handler and charges its fixed gas cost", () => {
  const memory = new RealModeMemory();
  memory.writeByte(0x100, 0xcd);
  memory.writeByte(0x101, 0x60);
  memory.writeByte(0x102, 0xf4);
  const gas = new GasMeter(7n);
  let observedInterrupt = -1;

  const cpu = new DosCpu(memory, gas, {
    registers: { cs: 0, ip: 0x100 },
    interruptHandler: (interruptNumber, registers) => {
      observedInterrupt = interruptNumber;
      registers.ax = 0x6020;
    },
  });

  assert.equal(cpu.run(), 2);
  assert.equal(observedInterrupt, 0x60);
  assert.equal(cpu.registers.ax, 0x6020);
  assert.equal(gas.used, 7n);
});

test("unsupported opcodes and unhandled interrupts fail explicitly", () => {
  const opcodeMemory = new RealModeMemory();
  opcodeMemory.writeByte(0, 0x64);
  const opcodeCpu = new DosCpu(opcodeMemory, new GasMeter(10n));
  assert.throws(() => opcodeCpu.step(), (error) => {
    assert.ok(error instanceof UnsupportedOpcodeError);
    assert.equal(error.opcode, 0x64);
    assert.equal(error.address, 0);
    return true;
  });

  const interruptMemory = new RealModeMemory();
  interruptMemory.writeByte(0, 0xcd);
  interruptMemory.writeByte(1, 0x21);
  const interruptCpu = new DosCpu(interruptMemory, new GasMeter(10n));
  assert.throws(() => interruptCpu.step(), (error) => {
    assert.ok(error instanceof UnsupportedInterruptError);
    assert.equal(error.interruptNumber, 0x21);
    return true;
  });
});

test("execution stops at the instruction limit", () => {
  const memory = new RealModeMemory();
  memory.writeByte(0, 0x90);
  memory.writeByte(1, 0x90);
  const cpu = new DosCpu(memory, new GasMeter(10n));
  assert.throws(() => cpu.run(2), (error) => {
    assert.ok(error instanceof InstructionLimitError);
    assert.equal(error.instructionLimit, 2);
    return true;
  });
  assert.equal(cpu.registers.ip, 2);
});

test("8086 arithmetic updates flags and conditional branches", () => {
  const memory = new RealModeMemory();
  memory.writeByte(0, 0xb0);
  memory.writeByte(1, 0xff);
  memory.writeByte(2, 0x04);
  memory.writeByte(3, 0x01);
  memory.writeByte(4, 0x74);
  memory.writeByte(5, 0x03);
  memory.writeByte(6, 0xb8);
  memory.writeByte(7, 0x34);
  memory.writeByte(8, 0x12);
  memory.writeByte(9, 0xf4);

  const cpu = new DosCpu(memory, new GasMeter(4n));
  assert.equal(cpu.run(), 4);
  assert.equal(cpu.registers.ax, 0);
  assert.equal(cpu.registers.flags & 0x0040, 0x0040);
  assert.equal(cpu.registers.flags & 0x0001, 0x0001);
  assert.equal(cpu.registers.flags & 0x0004, 0x0004);
});

test("8086 ModRM direct addressing, segment defaults, and stack calls are deterministic", () => {
  const memory = new RealModeMemory();
  const code = [
    0xc7, 0x06, 0x00, 0x02, 0x34, 0x12,
    0x8b, 0x1e, 0x00, 0x02,
    0xc7, 0x46, 0x00, 0xcd, 0xab,
    0xe8, 0x01, 0x00,
    0xf4,
    0xb8, 0x78, 0x56,
    0xc3,
  ];
  code.forEach((value, index) => memory.writeByte(index, value));
  const cpu = new DosCpu(memory, new GasMeter(7n), {
    registers: { ss: 0x2000, bp: 0x0300 },
  });

  assert.equal(cpu.run(), 7);
  assert.equal(cpu.registers.bx, 0x1234);
  assert.equal(cpu.registers.ax, 0x5678);
  assert.equal(cpu.registers.sp, 0);
  assert.equal(memory.readSegmentedByte(0x2000, 0x0300), 0xcd);
  assert.equal(memory.readSegmentedByte(0x2000, 0x0301), 0xab);
});

test("REP MOVSB charges and counts each copy while updating SI, DI, and CX", () => {
  const memory = new RealModeMemory();
  const code = [
    0xbe, 0x00, 0x02,
    0xbf, 0x00, 0x03,
    0xb9, 0x03, 0x00,
    0xf3, 0xa4,
    0xf4,
  ];
  code.forEach((value, index) => memory.writeByte(index, value));
  memory.writeByte(0x200, 0x11);
  memory.writeByte(0x201, 0x22);
  memory.writeByte(0x202, 0x33);
  const gas = new GasMeter(7n);
  const cpu = new DosCpu(memory, gas);

  assert.equal(cpu.run(), 7);
  assert.equal(gas.used, 7n);
  assert.equal(cpu.registers.cx, 0);
  assert.equal(cpu.registers.si, 0x203);
  assert.equal(cpu.registers.di, 0x303);
  assert.deepEqual(
    Array.from({ length: 3 }, (_, index) => memory.readByte(0x300 + index)),
    [0x11, 0x22, 0x33],
  );
});

test("REPNE SCASB stops on a matching byte and a zero count accesses no memory", () => {
  const memory = new RealModeMemory();
  const code = [
    0xb0, 0x22,
    0xbf, 0x00, 0x02,
    0xb9, 0x04, 0x00,
    0xf2, 0xae,
    0xf3, 0xa4,
    0xf4,
  ];
  code.forEach((value, index) => memory.writeByte(index, value));
  memory.writeByte(0x200, 0x11);
  memory.writeByte(0x201, 0x22);
  const gas = new GasMeter(8n);
  const cpu = new DosCpu(memory, gas);

  assert.equal(cpu.run(), 8);
  assert.equal(cpu.registers.cx, 0);
  assert.equal(cpu.registers.di, 0x204);
  assert.equal(cpu.registers.flags & 0x0040, 0x0040);
  assert.deepEqual([memory.readByte(0x202), memory.readByte(0x203)], [0xb0, 0x22]);

  const zeroCountMemory = new RealModeMemory();
  zeroCountMemory.writeByte(0, 0xf3);
  zeroCountMemory.writeByte(1, 0xa4);
  zeroCountMemory.writeByte(2, 0xf4);
  const zeroCountCpu = new DosCpu(zeroCountMemory, new GasMeter(2n), {
    registers: { cx: 0, si: 0xffff, di: 0xffff },
  });
  assert.equal(zeroCountCpu.run(), 2);
  assert.equal(zeroCountCpu.registers.si, 0xffff);
  assert.equal(zeroCountCpu.registers.di, 0xffff);
});

test("REPE CMPSB stops at the first differing byte", () => {
  const memory = new RealModeMemory();
  [
    0xbe, 0x00, 0x02,
    0xbf, 0x00, 0x03,
    0xb9, 0x03, 0x00,
    0xf3, 0xa6,
    0xf4,
  ].forEach((value, index) => memory.writeByte(index, value));
  memory.writeByte(0x200, 1);
  memory.writeByte(0x201, 2);
  memory.writeByte(0x202, 3);
  memory.writeByte(0x300, 1);
  memory.writeByte(0x301, 9);
  memory.writeByte(0x302, 3);
  const cpu = new DosCpu(memory, new GasMeter(6n));

  assert.equal(cpu.run(), 6);
  assert.equal(cpu.registers.cx, 1);
  assert.equal(cpu.registers.si, 0x202);
  assert.equal(cpu.registers.di, 0x302);
  assert.equal(cpu.registers.flags & 0x0040, 0);
});

test("REP string operations cannot exceed the instruction limit", () => {
  const memory = new RealModeMemory();
  [0xb9, 0x03, 0x00, 0xf3, 0xa4, 0xf4].forEach((value, index) =>
    memory.writeByte(index, value),
  );
  const cpu = new DosCpu(memory, new GasMeter(10n));
  assert.throws(() => cpu.run(3), InstructionLimitError);
  assert.equal(cpu.registers.cx, 1);
});

test("8086 shifts update carry and overflow for a single-bit shift", () => {
  const memory = new RealModeMemory();
  [0xb8, 0x01, 0x80, 0xd1, 0xe0, 0xf4].forEach((value, index) =>
    memory.writeByte(index, value),
  );
  const cpu = new DosCpu(memory, new GasMeter(3n));

  assert.equal(cpu.run(), 3);
  assert.equal(cpu.registers.ax, 2);
  assert.equal(cpu.registers.flags & 0x0001, 0x0001);
  assert.equal(cpu.registers.flags & 0x0800, 0x0800);
});

test("8086 unsigned multiply and divide use AX/DX and raise divide errors", () => {
  const multiplyMemory = new RealModeMemory();
  [0xb0, 0x10, 0xb3, 0x10, 0xf6, 0xe3, 0xf4].forEach((value, index) =>
    multiplyMemory.writeByte(index, value),
  );
  const multiplyCpu = new DosCpu(multiplyMemory, new GasMeter(4n));
  assert.equal(multiplyCpu.run(), 4);
  assert.equal(multiplyCpu.registers.ax, 0x0100);
  assert.equal(multiplyCpu.registers.flags & 0x0801, 0x0801);

  const divideMemory = new RealModeMemory();
  [0xb8, 0x00, 0x01, 0xb3, 0x10, 0xf6, 0xf3, 0xf4].forEach((value, index) =>
    divideMemory.writeByte(index, value),
  );
  const divideCpu = new DosCpu(divideMemory, new GasMeter(4n));
  assert.equal(divideCpu.run(), 4);
  assert.equal(divideCpu.registers.ax, 0x0010);

  const zeroDivisionMemory = new RealModeMemory();
  [0xf6, 0xf3].forEach((value, index) => zeroDivisionMemory.writeByte(index, value));
  assert.throws(
    () => new DosCpu(zeroDivisionMemory, new GasMeter(2n)).step(),
    CpuDivideError,
  );
});

test("8086 far call/return and LES load offset and segment state", () => {
  const memory = new RealModeMemory();
  const code = [
    0x9a, 0x08, 0x00, 0x00, 0x01,
    0xf4,
  ];
  code.forEach((value, index) => memory.writeByte(index, value));
  [0xb8, 0x34, 0x12, 0xcb].forEach((value, index) => memory.writeByte(0x1008 + index, value));
  memory.writeWord(0x0200, 0x3456);
  memory.writeWord(0x0202, 0x789a);
  [0xc4, 0x1e, 0x00, 0x02, 0xf4].forEach((value, index) =>
    memory.writeByte(0x20 + index, value),
  );
  const cpu = new DosCpu(memory, new GasMeter(4n), {
    registers: { ss: 0x2000, sp: 0x1000 },
  });

  assert.equal(cpu.run(), 4);
  assert.equal(cpu.registers.ax, 0x1234);
  assert.equal(cpu.registers.sp, 0x1000);
  assert.equal(cpu.registers.cs, 0);

  const lesCpu = new DosCpu(memory, new GasMeter(2n), { registers: { ip: 0x20 } });
  assert.equal(lesCpu.run(), 2);
  assert.equal(lesCpu.registers.bx, 0x3456);
  assert.equal(lesCpu.registers.es, 0x789a);
});

test("8086 decimal and ASCII adjust instructions are deterministic", () => {
  const decimalMemory = new RealModeMemory();
  [0xb0, 0x9a, 0x27, 0xf4].forEach((value, index) => decimalMemory.writeByte(index, value));
  const decimalCpu = new DosCpu(decimalMemory, new GasMeter(3n));
  assert.equal(decimalCpu.run(), 3);
  assert.equal(decimalCpu.registers.ax & 0xff, 0);
  assert.equal(decimalCpu.registers.flags & 0x0011, 0x0011);

  const asciiMemory = new RealModeMemory();
  [
    0xb8, 0x03, 0x02,
    0xd5, 0x0a,
    0xd4, 0x0a,
    0xf4,
  ].forEach((value, index) => asciiMemory.writeByte(index, value));
  const asciiCpu = new DosCpu(asciiMemory, new GasMeter(4n));
  assert.equal(asciiCpu.run(), 4);
  assert.equal(asciiCpu.registers.ax, 0x0203);
});

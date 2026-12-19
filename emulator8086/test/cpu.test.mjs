import assert from "node:assert/strict";
import test from "node:test";
import { Cpu8086, RealModeMemory, UnsupportedOpcodeError } from "../dist/index.js";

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

test("pushes and pops words through SS:SP", () => {
  const cpu = createCpu([0xb8, 0x78, 0x56, 0x50, 0x5b, 0xf4]);
  cpu.registers.ss = 0x1000;
  cpu.registers.sp = 0x100;

  cpu.run(10);

  assert.equal(cpu.registers.bx, 0x5678);
  assert.equal(cpu.registers.sp, 0x100);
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

test("reports unsupported opcodes with the original code location", () => {
  const cpu = createCpu([0xff]);

  assert.throws(
    () => cpu.step(),
    (error) =>
      error instanceof UnsupportedOpcodeError &&
      error.opcode === 0xff &&
      error.cs === 0 &&
      error.ip === 0x7c00,
  );
});

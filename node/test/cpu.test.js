import assert from "node:assert/strict";
import { test } from "node:test";

import { GasMeter } from "../dist/gas-meter.js";
import {
  DosCpu,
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
  opcodeMemory.writeByte(0, 0x00);
  const opcodeCpu = new DosCpu(opcodeMemory, new GasMeter(10n));
  assert.throws(() => opcodeCpu.step(), (error) => {
    assert.ok(error instanceof UnsupportedOpcodeError);
    assert.equal(error.opcode, 0x00);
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

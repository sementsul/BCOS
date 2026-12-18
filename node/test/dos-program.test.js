import assert from "node:assert/strict";
import { test } from "node:test";

import {
  DosCpu,
  GasMeter,
  loadComProgram,
  MAX_COM_PROGRAM_SIZE,
  PROGRAM_SEGMENT_PREFIX_SIZE,
  RealModeMemory,
} from "../dist/index.js";

test("COM loader creates a PSP, command tail, stack, and CPU register state", () => {
  const snapshot = new RealModeMemory().snapshot();
  snapshot[0x80000] = 0x55;
  const commandTail = new TextEncoder().encode("arg");
  const loaded = loadComProgram(Uint8Array.from([0xb8, 0x34, 0x12, 0xf4]), {
    baseSnapshot: snapshot,
    pspSegment: 0x1000,
    topMemorySegment: 0x9fff,
    commandTail,
  });

  assert.equal(loaded.memory.readSegmentedByte(0x1000, 0), 0xcd);
  assert.equal(loaded.memory.readSegmentedByte(0x1000, 1), 0x20);
  assert.equal(loaded.memory.readWord(0x10002), 0x9fff);
  assert.equal(loaded.memory.readSegmentedByte(0x1000, 0x80), 3);
  assert.equal(loaded.memory.readSegmentedByte(0x1000, 0x81), "a".charCodeAt(0));
  assert.equal(loaded.memory.readSegmentedByte(0x1000, 0x84), 0x0d);
  assert.equal(loaded.memory.readWord(0x1fffe), 0);
  assert.equal(loaded.memory.readByte(0x80000), 0x55);
  assert.equal(loaded.memory.readByte(0x10100), 0xb8);
  assert.deepEqual(loaded.registers, {
    ax: 0,
    bx: 0,
    cx: 0,
    dx: 0,
    si: 0,
    di: 0,
    bp: 0,
    sp: 0xfffe,
    cs: 0x1000,
    ds: 0x1000,
    es: 0x1000,
    ss: 0x1000,
    ip: PROGRAM_SEGMENT_PREFIX_SIZE,
    flags: 0x0202,
  });

  const cpu = new DosCpu(loaded.memory, new GasMeter(2n), { registers: loaded.registers });
  assert.equal(cpu.run(), 2);
  assert.equal(cpu.registers.ax, 0x1234);
});

test("COM loader rejects oversized code, command tails, and wrapping layouts", () => {
  assert.throws(() => loadComProgram(new Uint8Array(MAX_COM_PROGRAM_SIZE + 1)), RangeError);
  assert.throws(() => loadComProgram(new Uint8Array(), {
    commandTail: new Uint8Array(127),
  }), RangeError);
  assert.throws(() => loadComProgram(Uint8Array.from([1]), {
    pspSegment: 0xf000,
  }), RangeError);
});

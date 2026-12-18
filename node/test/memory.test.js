import assert from "node:assert/strict";
import { test } from "node:test";

import {
  REAL_MODE_MEMORY_SIZE,
  RealModeMemory,
  toPhysicalAddress,
} from "../dist/memory.js";

test("real-mode memory is exactly one mebibyte and words are little-endian", () => {
  const memory = new RealModeMemory();
  assert.equal(memory.snapshot().length, REAL_MODE_MEMORY_SIZE);

  memory.writeWord(0x1234, 0xabcd);
  assert.equal(memory.readByte(0x1234), 0xcd);
  assert.equal(memory.readWord(0x1234), 0xabcd);
});

test("snapshots and forks do not share mutable memory", () => {
  const source = new Uint8Array(REAL_MODE_MEMORY_SIZE);
  source[0x100] = 0x90;
  const memory = new RealModeMemory(source);
  const fork = memory.fork();
  const exportedSnapshot = memory.snapshot();

  source[0x100] = 0;
  exportedSnapshot[0x100] = 0;
  fork.writeByte(0x100, 0xcc);

  assert.equal(memory.readByte(0x100), 0x90);
  assert.equal(fork.readByte(0x100), 0xcc);
});

test("segment:offset maps to a wrapped 20-bit physical address", () => {
  assert.equal(toPhysicalAddress(0xffff, 0x10), 0);
  assert.equal(toPhysicalAddress(0x1234, 0x5678), 0x179b8);
  assert.throws(() => toPhysicalAddress(0x10000, 0), RangeError);
});

test("memory access rejects out-of-range addresses and malformed snapshots", () => {
  const memory = new RealModeMemory();
  assert.throws(() => new RealModeMemory(new Uint8Array(1)), RangeError);
  assert.throws(() => memory.readByte(REAL_MODE_MEMORY_SIZE), RangeError);
  assert.throws(() => memory.writeWord(REAL_MODE_MEMORY_SIZE - 1, 0x1234), RangeError);
  assert.throws(() => memory.writeByte(0, 0x100), RangeError);
});

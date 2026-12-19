import assert from "node:assert/strict";
import test from "node:test";
import { REAL_MODE_MEMORY_SIZE, RealModeMemory } from "../dist/memory.js";

test("maps segmented addresses and wraps 8086 physical addresses at 1 MiB", () => {
  const memory = new RealModeMemory();
  memory.writeByte(0x1000, 0x0010, 0xa5);
  assert.equal(memory.readByte(0x1001, 0x0000), 0xa5);

  memory.writePhysical(0x100000, 0x7b);
  assert.equal(memory.readPhysical(0), 0x7b);
});

test("wraps a word offset at 0xffff within the same segment", () => {
  const memory = new RealModeMemory();
  memory.writeByte(0x2000, 0xffff, 0x34);
  memory.writeByte(0x2000, 0x0000, 0x12);

  assert.equal(memory.readWord(0x2000, 0xffff), 0x1234);
});

test("snapshots and clones are isolated copies", () => {
  const memory = new RealModeMemory();
  memory.writeByte(0, 0x500, 0x11);
  const snapshot = memory.snapshot();
  const fork = memory.clone();

  fork.writeByte(0, 0x500, 0x22);
  memory.restore(snapshot);

  assert.equal(memory.readByte(0, 0x500), 0x11);
  assert.equal(fork.readByte(0, 0x500), 0x22);
  assert.equal(snapshot.byteLength, REAL_MODE_MEMORY_SIZE);
});

test("rejects invalid snapshots and out-of-range physical loads", () => {
  const memory = new RealModeMemory();

  assert.throws(() => memory.restore(new Uint8Array(512)), /exactly 1 MiB/);
  assert.throws(
    () => memory.loadPhysical(REAL_MODE_MEMORY_SIZE - 1, new Uint8Array(2)),
    /outside the 1 MiB/,
  );
  assert.throws(() => new RealModeMemory(new Uint8Array(REAL_MODE_MEMORY_SIZE + 1)));
});

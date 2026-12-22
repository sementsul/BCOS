import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createCpuRegisters,
  createInt60Handler,
  INT60_CARRY_FLAG,
  INT60_CONTEXT_SIZE,
  GasMeter,
  keccak256Hex,
  RealModeMemory,
  StateManager,
} from "../dist/index.js";

const CONTRACT = "0x1111111111111111111111111111111111111111";
const SENDER = "0x2222222222222222222222222222222222222222";
const ORIGIN = "0x3333333333333333333333333333333333333333";
const TARGET = "0x4444444444444444444444444444444444444444";
const SEGMENT = 0x1000;

function setup(overrides = {}) {
  const state = new StateManager();
  const transaction = state.beginTransaction();
  const context = {
    calldata: new Uint8Array([0x12, 0x34, 0x56]),
    contractAddress: CONTRACT,
    sender: SENDER,
    origin: ORIGIN,
    value: 17n,
    blockNumber: 23n,
    timestamp: 29n,
    state: transaction,
    gas: new GasMeter(100_000n),
    logs: [],
    ...overrides,
  };
  const memory = new RealModeMemory();
  const handler = createInt60Handler(context);
  return { context, handler, memory, registers: createCpuRegisters(), state, transaction };
}

function invoke(setupResult, functionCode, registers = {}) {
  const cpuRegisters = createCpuRegisters({ ax: functionCode << 8, ...registers });
  const result = setupResult.handler(0x60, cpuRegisters, setupResult.memory);
  return { cpuRegisters, result };
}

function write(memory, offset, bytes) {
  bytes.forEach((value, index) => memory.writeSegmentedByte(SEGMENT, offset + index, value));
}

function read(memory, offset, length) {
  return Uint8Array.from({ length }, (_, index) =>
    memory.readSegmentedByte(SEGMENT, offset + index),
  );
}

function bytesOfWord(value) {
  const bytes = new Uint8Array(32);
  for (let index = 31; index >= 0; index -= 1) {
    bytes[index] = Number(value & 0xffn);
    value >>= 8n;
  }
  return bytes;
}

test("copies calldata and returns ABI bytes while halting the COM program", () => {
  const setupResult = setup();
  const copied = invoke(setupResult, 1, { ds: SEGMENT, dx: 0x200, cx: 3 });
  assert.equal(copied.cpuRegisters.ax, 3);
  assert.equal(copied.cpuRegisters.flags & INT60_CARRY_FLAG, 0);
  assert.deepEqual(read(setupResult.memory, 0x200, 3), setupResult.context.calldata);

  const returned = invoke(setupResult, 2, { ds: SEGMENT, dx: 0x200, cx: 3 });
  assert.equal(returned.result, "halt");
  assert.deepEqual(setupResult.context.returnData, setupResult.context.calldata);
});

test("storage syscalls use 32-byte big-endian keys and values", () => {
  const setupResult = setup();
  const key = bytesOfWord(0x1234n);
  const value = bytesOfWord(0xabcdn);
  write(setupResult.memory, 0x300, key);
  write(setupResult.memory, 0x340, value);

  invoke(setupResult, 4, { ds: SEGMENT, si: 0x300, dx: 0x340 });
  const loaded = invoke(setupResult, 3, { ds: SEGMENT, si: 0x300, es: SEGMENT, di: 0x380 });
  assert.equal(loaded.cpuRegisters.flags & INT60_CARRY_FLAG, 0);
  assert.deepEqual(read(setupResult.memory, 0x380, 32), value);
});

test("context syscall writes sender, origin, value, block, timestamp, and address", () => {
  const setupResult = setup();
  invoke(setupResult, 5, { es: SEGMENT, di: 0x400 });
  const data = read(setupResult.memory, 0x400, INT60_CONTEXT_SIZE);
  assert.equal(Buffer.from(data.subarray(0, 20)).toString("hex"), SENDER.slice(2));
  assert.equal(Buffer.from(data.subarray(20, 40)).toString("hex"), ORIGIN.slice(2));
  assert.equal(data[71], 17);
  assert.equal(data[79], 23);
  assert.equal(data[87], 29);
  assert.equal(Buffer.from(data.subarray(88)).toString("hex"), CONTRACT.slice(2));
});

test("chain ID syscall writes the 32902 domain identifier", () => {
  const setupResult = setup();
  invoke(setupResult, 0x0c, { es: SEGMENT, di: 0x440 });
  assert.equal(Buffer.from(read(setupResult.memory, 0x440, 32)).toString("hex"), `${"0".repeat(60)}8086`);
});

test("BNB transfer syscall debits the contract and credits the recipient", () => {
  const setupResult = setup();
  const recipient = "0x4444444444444444444444444444444444444444";
  setupResult.transaction.setBalance(CONTRACT, 100n);
  write(setupResult.memory, 0x500, Buffer.from(recipient.slice(2), "hex"));
  write(setupResult.memory, 0x540, bytesOfWord(35n));

  invoke(setupResult, 6, { ds: SEGMENT, si: 0x500, dx: 0x540 });
  assert.equal(setupResult.transaction.getBalance(CONTRACT), 65n);
  assert.equal(setupResult.transaction.getBalance(recipient), 35n);
});

test("BNB transfer syscall reads a full 256-bit amount through the DX memory pointer", () => {
  const setupResult = setup();
  const recipient = "0x4444444444444444444444444444444444444444";
  const amount = 1_000_000_000_000_000_000n;
  setupResult.transaction.setBalance(CONTRACT, amount * 2n);
  write(setupResult.memory, 0x500, Buffer.from(recipient.slice(2), "hex"));
  write(setupResult.memory, 0x540, bytesOfWord(amount));

  invoke(setupResult, 6, { ds: SEGMENT, si: 0x500, dx: 0x540 });
  assert.equal(setupResult.transaction.getBalance(CONTRACT), amount);
  assert.equal(setupResult.transaction.getBalance(recipient), amount);
});

test("keccak and ecrecover precompiles write 32-byte outputs", () => {
  const setupResult = setup();
  const input = Buffer.from("12 34 56".replaceAll(" ", ""), "hex");
  write(setupResult.memory, 0x600, input);
  invoke(setupResult, 7, { ds: SEGMENT, si: 0x600, cx: input.length, es: SEGMENT, di: 0x640 });
  assert.equal(`0x${Buffer.from(read(setupResult.memory, 0x640, 32)).toString("hex")}`, keccak256Hex(input));

  const recoveryInput = new Uint8Array(128);
  const r = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
  const n = 0xffff_ffff_ffff_ffff_ffff_ffff_ffff_fffebaaedce6af48a03bbfd25e8cd0364141n;
  [1n, 27n, r, r + 1n].forEach((value, word) =>
    recoveryInput.set(bytesOfWord(value % n), word * 32),
  );
  write(setupResult.memory, 0x680, recoveryInput);
  invoke(setupResult, 8, { ds: SEGMENT, si: 0x680, es: SEGMENT, di: 0x700 });
  assert.equal(
    Buffer.from(read(setupResult.memory, 0x700, 32)).toString("hex"),
    `${"0".repeat(24)}7e5f4552091a69125d5dfcb7b8c2659029395bdf`,
  );
});

test("nested calls commit on success and roll back on failure", () => {
  const setupResult = setup({
    invokeContract: ({ state, value, sender }) => {
      assert.equal(value, 2n);
      assert.equal(sender, CONTRACT);
      state.setStorage(CONTRACT, `0x${"0".repeat(63)}1`, `0x${"0".repeat(63)}2`);
      return { success: false, returnData: new Uint8Array() };
    },
  });
  setupResult.transaction.setBalance(CONTRACT, 5n);
  write(setupResult.memory, 0x740, Buffer.from(TARGET.slice(2), "hex"));
  write(setupResult.memory, 0x780, bytesOfWord(2n));
  let call = invoke(setupResult, 9, {
    ds: SEGMENT, si: 0x740, dx: 0x780, cx: 0, es: SEGMENT, di: 0x7c0, bp: 32,
  });
  assert.notEqual(call.cpuRegisters.flags & INT60_CARRY_FLAG, 0);
  assert.equal(setupResult.transaction.getStorage(CONTRACT, `0x${"0".repeat(63)}1`), `0x${"0".repeat(64)}`);
  assert.equal(setupResult.transaction.getBalance(CONTRACT), 5n);
  assert.equal(setupResult.transaction.getBalance(TARGET), 0n);

  setupResult.context.invokeContract = ({ state, value }) => {
    assert.equal(value, 2n);
    assert.equal(state.getBalance(TARGET), 2n);
    state.setStorage(CONTRACT, `0x${"0".repeat(63)}1`, `0x${"0".repeat(63)}2`);
    return { success: true, returnData: new Uint8Array([0xaa]) };
  };
  call = invoke(setupResult, 9, {
    ds: SEGMENT, si: 0x740, dx: 0x780, cx: 0, es: SEGMENT, di: 0x7c0, bp: 32,
  });
  assert.equal(call.cpuRegisters.flags & INT60_CARRY_FLAG, 0);
  assert.equal(call.cpuRegisters.cx, 1);
  assert.equal(read(setupResult.memory, 0x7c0, 1)[0], 0xaa);
  assert.equal(setupResult.transaction.getBalance(CONTRACT), 3n);
  assert.equal(setupResult.transaction.getBalance(TARGET), 2n);
  assert.equal(
    setupResult.transaction.getStorage(CONTRACT, `0x${"0".repeat(63)}1`),
    `0x${"0".repeat(63)}2`,
  );
});

test("cross-contract calls fail when the target chain is already executing", () => {
  const setupResult = setup({
    executingContracts: new Set([CONTRACT, TARGET]),
  });
  write(setupResult.memory, 0x741, Buffer.from(TARGET.slice(2), "hex"));
  write(setupResult.memory, 0x781, bytesOfWord(0n));
  const result = invoke(setupResult, 9, { ds: SEGMENT, si: 0x741, dx: 0x781, cx: 0, bp: 0 });
  assert.equal(result.cpuRegisters.flags & INT60_CARRY_FLAG, INT60_CARRY_FLAG);
});

test("log and U256 syscalls preserve EVM topic and arithmetic formats", () => {
  const setupResult = setup();
  const topic = bytesOfWord(0xabcden);
  write(setupResult.memory, 0x800, Uint8Array.from([1, ...topic]));
  write(setupResult.memory, 0x840, new Uint8Array([1, 2, 3]));
  invoke(setupResult, 10, { ds: SEGMENT, si: 0x800, dx: 0x840, cx: 3 });
  assert.deepEqual(setupResult.context.logs[0], {
    address: CONTRACT,
    topics: [`0x${Buffer.from(topic).toString("hex")}`],
    data: new Uint8Array([1, 2, 3]),
  });

  write(setupResult.memory, 0x880, bytesOfWord(20n));
  write(setupResult.memory, 0x8a0, bytesOfWord(3n));
  const multiplied = invoke(setupResult, 11, { ax: 0x0b02, ds: SEGMENT, si: 0x880, es: SEGMENT, di: 0x8e0 });
  assert.equal(multiplied.cpuRegisters.flags & INT60_CARRY_FLAG, 0);
  assert.equal(
    Buffer.from(read(setupResult.memory, 0x8e0, 32)).toString("hex"),
    "0".repeat(62) + "3c",
  );

  write(setupResult.memory, 0x900, bytesOfWord(0x10n));
  write(setupResult.memory, 0x920, bytesOfWord(0x20n));
  write(setupResult.memory, 0x940, bytesOfWord(0x08n));
  const mulDiv = invoke(setupResult, 11, {
    ax: 0x0b05, ds: SEGMENT, si: 0x900, es: SEGMENT, di: 0x960,
  });
  assert.equal(mulDiv.cpuRegisters.ax, 0);
  assert.equal(
    Buffer.from(read(setupResult.memory, 0x960, 32)).toString("hex"),
    "0".repeat(62) + "40",
  );

  write(setupResult.memory, 0x980, bytesOfWord(81n));
  const squareRoot = invoke(setupResult, 11, {
    ax: 0x0b04, ds: SEGMENT, si: 0x980, es: SEGMENT, di: 0x9a0,
  });
  assert.equal(
    Buffer.from(read(setupResult.memory, 0x9a0, 32)).toString("hex"),
    "0".repeat(62) + "09",
  );
});

test("invalid syscall inputs set carry and out-of-gas remains an execution error", () => {
  const setupResult = setup({ gas: new GasMeter(0n) });
  const invalid = invoke(setupResult, 0x0d);
  assert.notEqual(invalid.cpuRegisters.flags & INT60_CARRY_FLAG, 0);
  assert.throws(
    () => invoke(setupResult, 5, { es: SEGMENT, di: 0x900 }),
    /ran out of gas/i,
  );
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { createDosNode } from "../dist/core.js";

test("in-process SDK runs COM bytes without starting an HTTP server", () => {
  const node = createDosNode();
  const result = node.simulateCom(Uint8Array.from([0xb8, 0x34, 0x12, 0xf4]));

  assert.equal(result.halted, true);
  assert.equal(result.instructionCount, 2);
  assert.equal(result.gasUsed, 2n);
  assert.equal(result.registers.ax, 0x1234);
  assert.equal(node.state.revision, 0);
});

test("in-process SDK accepts isolated state and per-call execution limits", () => {
  const node = createDosNode({ instructionLimit: 10 });
  const result = node.simulateCom(Uint8Array.from([0xb8, 0x34, 0x12, 0xf4]), {
    gasLimit: 2n,
    instructionLimit: 2,
  });

  assert.equal(result.halted, true);
  assert.equal(result.gasUsed, 2n);
  assert.throws(
    () => node.simulateCom(Uint8Array.from([0xb8, 0x34, 0x12, 0xf4]), { gasLimit: 1n }),
    /ran out of gas/,
  );
});

test("in-process SDK executes INT 60h calldata and return-data syscalls in a fork", () => {
  const node = createDosNode();
  const result = node.simulateCom(Uint8Array.from([
    0xb8, 0x00, 0x01,
    0xba, 0x00, 0x02,
    0xb9, 0x03, 0x00,
    0xcd, 0x60,
    0xb8, 0x00, 0x02,
    0xcd, 0x60,
  ]), {
    call: {
      contractAddress: "0x1111111111111111111111111111111111111111",
      sender: "0x2222222222222222222222222222222222222222",
      origin: "0x3333333333333333333333333333333333333333",
      calldata: Uint8Array.from([0xaa, 0xbb, 0xcc]),
    },
  });

  assert.equal(result.halted, true);
  assert.deepEqual(result.returnData, Uint8Array.from([0xaa, 0xbb, 0xcc]));
  assert.deepEqual(result.logs, []);
});

test("in-process SDK isolates each execution from its immutable base snapshot", () => {
  const snapshot = new Uint8Array(1 << 20);
  snapshot[0x10200] = 0x34;
  snapshot[0x10201] = 0x12;
  const node = createDosNode({ baseSnapshot: snapshot });
  snapshot[0x10200] = 0;

  const read = Uint8Array.from([0x8b, 0x06, 0x00, 0x02, 0xf4]);
  const write = Uint8Array.from([0xc7, 0x06, 0x00, 0x02, 0x78, 0x56, 0xf4]);
  assert.equal(node.simulateCom(read).registers.ax, 0x1234);
  assert.equal(node.simulateCom(write).halted, true);
  assert.equal(node.simulateCom(read).registers.ax, 0x1234);
});

test("in-process SDK rolls back INT 60h storage after successful simulation and out-of-gas", () => {
  const snapshot = new Uint8Array(1 << 20);
  const key = Buffer.from(`0x${"0".repeat(63)}1`.slice(2), "hex");
  const value = Buffer.from(`0x${"0".repeat(63)}2`.slice(2), "hex");
  snapshot.set(key, 0x10300);
  snapshot.set(value, 0x10320);
  const contractAddress = "0x1111111111111111111111111111111111111111";
  const call = {
    contractAddress,
    sender: "0x2222222222222222222222222222222222222222",
    origin: "0x3333333333333333333333333333333333333333",
  };
  const code = Uint8Array.from([
    0xbe, 0x00, 0x03,
    0xba, 0x20, 0x03,
    0xb8, 0x00, 0x04,
    0xcd, 0x60,
    0xf4,
  ]);
  const node = createDosNode({ baseSnapshot: snapshot });

  assert.equal(node.simulateCom(code, { call, gasLimit: 210n }).halted, true);
  assert.equal(node.state.getStorage(contractAddress, `0x${"0".repeat(63)}1`), `0x${"0".repeat(64)}`);
  assert.throws(
    () => node.simulateCom(code, { call, gasLimit: 208n }),
    /ran out of gas/i,
  );
  assert.equal(node.state.getStorage(contractAddress, `0x${"0".repeat(63)}1`), `0x${"0".repeat(64)}`);
});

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

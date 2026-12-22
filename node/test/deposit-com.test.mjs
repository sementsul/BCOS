import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { executeComInTransaction, GasMeter, StateManager } from "../dist/index.js";

const contractPath = path.join(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
  "contracts",
  "bridge-com",
  "DEPOSIT.COM",
);

const SELECTOR = "f340fa01";
const RECIPIENT = "4444444444444444444444444444444444444444";
const TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";
const VALUE = 1_000_000_000_000_000_000n;

function calldata() {
  return new Uint8Array(Buffer.concat([
    Buffer.from(SELECTOR, "hex"),
    Buffer.from(RECIPIENT, "hex"),
  ]));
}

function run(code, options = {}) {
  const state = new StateManager();
  const transaction = state.beginTransaction();
  const result = executeComInTransaction(transaction, code, new GasMeter(5_000_000n), {
    instructionLimit: 5000,
    call: {
      calldata: options.calldata ?? calldata(),
      contractAddress: "0x1111111111111111111111111111111111111111",
      sender: "0x2222222222222222222222222222222222222222",
      origin: "0x2222222222222222222222222222222222222222",
      value: options.value ?? VALUE,
      blockNumber: 7n,
      timestamp: 0n,
      chainId: 32902n,
    },
  });
  return { result, transaction };
}

test("the deposit contract announces the deposit it locks", () => {
  const code = new Uint8Array(fs.readFileSync(contractPath));
  const { result, transaction } = run(code);
  transaction.commit();

  assert.equal(result.halted, true);
  assert.equal((result.logs ?? []).length, 1);
  const log = result.logs[0];
  assert.equal(log.address, "0x1111111111111111111111111111111111111111");
  assert.deepEqual(log.topics, [TOPIC]);
  const data = Buffer.from(Object.values(log.data));
  assert.equal(data.subarray(0, 20).toString("hex"), RECIPIENT);
  assert.equal(BigInt(`0x${data.subarray(20, 52).toString("hex")}`), VALUE);
});

test("the deposit contract refuses a call without a value", () => {
  const code = new Uint8Array(fs.readFileSync(contractPath));
  const { result } = run(code, { value: 0n });
  assert.equal((result.logs ?? []).length, 0);
});

test("the deposit contract refuses a call with the wrong selector", () => {
  const code = new Uint8Array(fs.readFileSync(contractPath));
  const { result } = run(code, {
    calldata: new Uint8Array(Buffer.concat([
      Buffer.from("deadbeef", "hex"),
      Buffer.from(RECIPIENT, "hex"),
    ])),
  });
  assert.equal((result.logs ?? []).length, 0);
});

test("the deposit contract refuses a call with the wrong length", () => {
  const code = new Uint8Array(fs.readFileSync(contractPath));
  const { result } = run(code, {
    calldata: new Uint8Array(Buffer.from(SELECTOR, "hex")),
  });
  assert.equal((result.logs ?? []).length, 0);
});

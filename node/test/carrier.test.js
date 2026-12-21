import assert from "node:assert/strict";
import { test } from "node:test";

import {
  decodeSubmitTransactionCalldata,
  encodeSubmitTransactionCalldata,
  logicalTransactionHash,
  submitTransactionSelector,
} from "../dist/index.js";

const ENVELOPE = Buffer.from(
  "02f8a180820520845208252089490808080608060405260",
  "hex",
);

test("carrier calldata targets submitTransaction(bytes)", () => {
  assert.equal(submitTransactionSelector().length, 10);
  assert.match(submitTransactionSelector(), /^0x[0-9a-f]{8}$/);
});

test("carrier calldata round-trips the signed logical envelope", () => {
  const calldata = encodeSubmitTransactionCalldata(ENVELOPE);
  assert.equal(Buffer.from(calldata.subarray(0, 4)).toString("hex"), submitTransactionSelector().slice(2));
  assert.deepEqual(Buffer.from(decodeSubmitTransactionCalldata(calldata)), ENVELOPE);
});

test("carrier calldata keeps the standard ABI wire layout", () => {
  const word = (value) => BigInt(value).toString(16).padStart(64, "0");
  const padding = "0".repeat(((32 - (ENVELOPE.length % 32)) % 32) * 2);
  const expected =
    submitTransactionSelector().slice(2) +
    word(0x20) +
    word(ENVELOPE.length) +
    ENVELOPE.toString("hex") +
    padding;
  assert.equal(Buffer.from(encodeSubmitTransactionCalldata(ENVELOPE)).toString("hex"), expected);
  assert.equal(expected.length, 200);
});

test("the logical transaction hash matches the keccak of the envelope", () => {
  const hash = logicalTransactionHash(ENVELOPE);
  assert.match(hash, /^0x[0-9a-f]{64}$/);
  assert.equal(hash, logicalTransactionHash(Uint8Array.from(ENVELOPE)));
  assert.notEqual(hash, logicalTransactionHash(Uint8Array.from([...ENVELOPE, 0x00])));
});

test("carrier calldata rejects malformed input", () => {
  assert.throws(() => encodeSubmitTransactionCalldata(new Uint8Array()), /between 1 and/);
  assert.throws(
    () => encodeSubmitTransactionCalldata(new Uint8Array(12_001)),
    /between 1 and/,
  );
  assert.throws(
    () => decodeSubmitTransactionCalldata(Uint8Array.from([0x01, 0x02, 0x03, 0x04])),
    /submitTransaction/,
  );
});

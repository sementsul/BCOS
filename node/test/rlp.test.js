import assert from "node:assert/strict";
import { test } from "node:test";

import { decodeRlp, encodeRlp } from "../dist/rlp.js";

function hex(value) {
  return Uint8Array.from(Buffer.from(value, "hex"));
}

test("RLP encodes and decodes canonical byte strings and nested lists", () => {
  const vectors = [
    { value: new Uint8Array(), encoded: "80" },
    { value: hex("7f"), encoded: "7f" },
    { value: hex("80"), encoded: "8180" },
    { value: hex("646f67"), encoded: "83646f67" },
    { value: [hex("636174"), [hex("646f67"), new Uint8Array()]], encoded: "ca83636174c583646f6780" },
  ];

  for (const vector of vectors) {
    const encoded = encodeRlp(vector.value);
    assert.equal(Buffer.from(encoded).toString("hex"), vector.encoded);
    assert.deepEqual(decodeRlp(encoded), vector.value);
  }
});

test("RLP long string and list encodings use length-of-length fields", () => {
  const payload = new Uint8Array(56).fill(0x61);
  const encodedString = encodeRlp(payload);
  assert.equal(encodedString[0], 0xb8);
  assert.equal(encodedString[1], 56);
  assert.deepEqual(decodeRlp(encodedString), payload);

  const encodedList = encodeRlp([payload]);
  assert.equal(encodedList[0], 0xf8);
  assert.equal(encodedList[1], 58);
  assert.deepEqual(decodeRlp(encodedList), [payload]);
});

test("RLP rejects truncated, non-canonical, and trailing data", () => {
  for (const encoded of ["", "8101", "b80101", "b90038", "f80180", "ff0000000000"]) {
    assert.throws(() => decodeRlp(hex(encoded)));
  }
  assert.throws(() => decodeRlp(hex("8080")), /trailing bytes/);
});

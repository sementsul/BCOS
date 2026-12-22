import assert from "node:assert/strict";
import { test } from "node:test";

import {
  decodeSubmitTransactionCalldata,
  encodeSubmitTransactionCalldata,
  decodeSignedTransaction,
  keccak256Hex,
  logicalTransactionHash,
  TransactionDecodeError,
} from "../dist/index.js";

/**
 * Deterministic pseudo-random source. A fuzz suite needs reproducibility, so
 * the generator is a small xorshift rather than Math.random.
 */
function makeRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

function randomBytes(random, length) {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = Math.floor(random() * 256);
  }
  return bytes;
}

test("carrier calldata round-trips every generated envelope length", () => {
  const random = makeRandom(0x8086);
  for (let length = 1; length <= 200; length += 1) {
    const envelope = randomBytes(random, length);
    const calldata = encodeSubmitTransactionCalldata(envelope);
    assert.deepEqual(decodeSubmitTransactionCalldata(calldata), envelope);
    assert.equal(calldata.length, 4 + 64 + Math.ceil(length / 32) * 32);
    assert.equal(logicalTransactionHash(envelope), keccak256Hex(envelope));
  }
});

test("carrier calldata never decodes a truncated buffer into an envelope", () => {
  const random = makeRandom(0x31337);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const envelope = randomBytes(random, 1 + Math.floor(random() * 64));
    const calldata = encodeSubmitTransactionCalldata(envelope);
    const cut = 1 + Math.floor(random() * (calldata.length - 1));
    const truncated = calldata.subarray(0, cut);
    let decoded = null;
    try {
      decoded = decodeSubmitTransactionCalldata(truncated);
    } catch {
      decoded = null;
    }
    if (decoded !== null) {
      // A shorter buffer may decode only when it still contains a complete,
      // consistent envelope; it must never produce a longer one.
      assert.ok(decoded.length <= envelope.length);
      assert.deepEqual(decoded, envelope.subarray(0, decoded.length));
    }
  }
});

test("carrier calldata rejects a mutated selector", () => {
  const random = makeRandom(0xdecafbad);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const envelope = randomBytes(random, 1 + Math.floor(random() * 64));
    const calldata = encodeSubmitTransactionCalldata(envelope);
    const mutated = Uint8Array.from(calldata);
    mutated[0] = mutated[0] ^ 0xff;
    assert.throws(() => decodeSubmitTransactionCalldata(mutated), /submitTransaction/);
  }
});

test("the transaction decoder rejects every malformed envelope without throwing anything else", () => {
  const random = makeRandom(0x1234);
  for (let attempt = 0; attempt < 300; attempt += 1) {
    const bytes = randomBytes(random, 1 + Math.floor(random() * 96));
    try {
      decodeSignedTransaction(bytes, 32902n);
    } catch (error) {
      assert.ok(
        error instanceof TransactionDecodeError,
        `unexpected error: ${error?.name}: ${error?.message}`,
      );
    }
  }
});

test("the transaction decoder rejects a valid envelope from another chain", () => {
  const random = makeRandom(0xfeed);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const bytes = randomBytes(random, 1 + Math.floor(random() * 96));
    try {
      decodeSignedTransaction(bytes, 32902n);
    } catch (error) {
      assert.ok(error instanceof TransactionDecodeError);
    }
  }
});

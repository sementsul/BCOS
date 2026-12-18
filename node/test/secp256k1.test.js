import assert from "node:assert/strict";
import { test } from "node:test";

import { recoverAddressFromEvmInput } from "../dist/secp256k1.js";

const GENERATOR_X = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const CURVE_ORDER = 0xffff_ffff_ffff_ffff_ffff_ffff_ffff_fffebaaedce6af48a03bbfd25e8cd0364141n;

function writeWord(target, offset, value) {
  for (let index = offset + 31; index >= offset; index -= 1) {
    target[index] = Number(value & 0xffn);
    value >>= 8n;
  }
}

test("recovers the EVM address for a valid secp256k1 signature", () => {
  const input = new Uint8Array(128);
  const r = GENERATOR_X;
  const s = (r + 1n) % CURVE_ORDER;
  writeWord(input, 0, 1n);
  writeWord(input, 32, 27n);
  writeWord(input, 64, r);
  writeWord(input, 96, s);

  assert.equal(recoverAddressFromEvmInput(input), "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
});

test("returns null for malformed or invalid EVM ecrecover inputs", () => {
  assert.equal(recoverAddressFromEvmInput(new Uint8Array(127)), null);
  const input = new Uint8Array(128);
  writeWord(input, 32, 29n);
  assert.equal(recoverAddressFromEvmInput(input), null);
  writeWord(input, 32, 0n);
  assert.equal(recoverAddressFromEvmInput(input), null);
});

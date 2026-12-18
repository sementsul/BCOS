import assert from "node:assert/strict";
import { test } from "node:test";

import {
  U256_MAX,
  u256Add,
  u256Div,
  u256Mul,
  u256MulDiv,
  u256Sqrt,
  u256Sub,
} from "../dist/core.js";

test("U256 addition, subtraction, multiplication, and division use checked bounds", () => {
  assert.equal(u256Add(3n, 4n), 7n);
  assert.equal(u256Sub(7n, 4n), 3n);
  assert.equal(u256Mul(7n, 4n), 28n);
  assert.equal(u256Div(29n, 4n), 7n);

  assert.throws(() => u256Add(U256_MAX, 1n), RangeError);
  assert.throws(() => u256Sub(0n, 1n), RangeError);
  assert.throws(() => u256Mul(U256_MAX, 2n), RangeError);
  assert.throws(() => u256Div(1n, 0n), RangeError);
});

test("integer square root is floored and mulDiv keeps a wide intermediate", () => {
  assert.equal(u256Sqrt(0n), 0n);
  assert.equal(u256Sqrt(15n), 3n);
  assert.equal(u256Sqrt(U256_MAX), (1n << 128n) - 1n);
  assert.equal(u256MulDiv(U256_MAX, 2n, 2n), U256_MAX);
  assert.throws(() => u256MulDiv(1n, 1n, 0n), RangeError);
  assert.throws(() => u256MulDiv(U256_MAX, U256_MAX, 1n), RangeError);
});

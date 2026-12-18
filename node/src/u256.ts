export const U256_MAX = (1n << 256n) - 1n;
export const U256_MODULUS = 1n << 256n;

export function assertU256(value: bigint, name = "value"): void {
  if (value < 0n || value > U256_MAX) {
    throw new RangeError(`${name} must be an unsigned 256-bit integer.`);
  }
}

export function u256Add(left: bigint, right: bigint): bigint {
  assertU256(left, "left operand");
  assertU256(right, "right operand");
  const result = left + right;
  assertU256(result, "addition result");
  return result;
}

export function u256Sub(left: bigint, right: bigint): bigint {
  assertU256(left, "left operand");
  assertU256(right, "right operand");
  if (right > left) throw new RangeError("Unsigned 256-bit subtraction underflow.");
  return left - right;
}

export function u256Mul(left: bigint, right: bigint): bigint {
  assertU256(left, "left operand");
  assertU256(right, "right operand");
  const result = left * right;
  assertU256(result, "multiplication result");
  return result;
}

export function u256Div(dividend: bigint, divisor: bigint): bigint {
  assertU256(dividend, "dividend");
  assertU256(divisor, "divisor");
  if (divisor === 0n) throw new RangeError("Unsigned 256-bit division by zero.");
  return dividend / divisor;
}

export function u256Sqrt(value: bigint): bigint {
  assertU256(value);
  if (value < 2n) return value;

  let estimate = value;
  let next = (estimate + 1n) >> 1n;
  while (next < estimate) {
    estimate = next;
    next = (estimate + value / estimate) >> 1n;
  }
  return estimate;
}

export function u256MulDiv(multiplicand: bigint, multiplier: bigint, divisor: bigint): bigint {
  assertU256(multiplicand, "multiplicand");
  assertU256(multiplier, "multiplier");
  assertU256(divisor, "divisor");
  if (divisor === 0n) throw new RangeError("Unsigned 256-bit mulDiv division by zero.");

  const result = (multiplicand * multiplier) / divisor;
  assertU256(result, "mulDiv result");
  return result;
}

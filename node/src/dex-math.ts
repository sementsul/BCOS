import { assertU256, u256Add, u256Div, u256Mul, u256MulDiv, u256Sub, u256Sqrt } from "./u256.js";

export const AMM_FEE_NUMERATOR = 997n;
export const AMM_FEE_DENOMINATOR = 1000n;
export const MINIMUM_LIQUIDITY = 1000n;

export function quote(amountA: bigint, reserveA: bigint, reserveB: bigint): bigint {
  assertPositive(amountA, "amountA");
  assertPositive(reserveA, "reserveA");
  assertPositive(reserveB, "reserveB");
  return u256MulDiv(amountA, reserveB, reserveA);
}

export function getAmountOut(
  amountIn: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
): bigint {
  assertPositive(amountIn, "amountIn");
  assertPositive(reserveIn, "reserveIn");
  assertPositive(reserveOut, "reserveOut");
  const amountInWithFee = u256Mul(amountIn, AMM_FEE_NUMERATOR);
  const denominator = u256Add(
    u256Mul(reserveIn, AMM_FEE_DENOMINATOR),
    amountInWithFee,
  );
  return u256MulDiv(amountInWithFee, reserveOut, denominator);
}

export function getAmountIn(
  amountOut: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
): bigint {
  assertPositive(amountOut, "amountOut");
  assertPositive(reserveIn, "reserveIn");
  assertPositive(reserveOut, "reserveOut");
  if (amountOut >= reserveOut) throw new RangeError("amountOut must be less than reserveOut.");
  const numerator = u256Mul(
    u256Mul(reserveIn, amountOut),
    AMM_FEE_DENOMINATOR,
  );
  const denominator = u256Mul(
    u256Sub(reserveOut, amountOut),
    AMM_FEE_NUMERATOR,
  );
  return u256Add(u256Div(numerator, denominator), 1n);
}

export function getLiquidityMinted(
  amountA: bigint,
  amountB: bigint,
  reserveA: bigint,
  reserveB: bigint,
  totalSupply: bigint,
): { liquidity: bigint; minimumLiquidity: bigint } {
  assertPositive(amountA, "amountA");
  assertPositive(amountB, "amountB");
  assertU256(reserveA, "reserveA");
  assertU256(reserveB, "reserveB");
  assertU256(totalSupply, "totalSupply");

  if (totalSupply === 0n) {
    const root = u256Sqrt(u256Mul(amountA, amountB));
    if (root <= MINIMUM_LIQUIDITY) {
      throw new RangeError("Initial liquidity must exceed the locked minimum.");
    }
    return {
      liquidity: root - MINIMUM_LIQUIDITY,
      minimumLiquidity: MINIMUM_LIQUIDITY,
    };
  }
  if (reserveA === 0n || reserveB === 0n) {
    throw new RangeError("Existing liquidity requires non-zero reserves.");
  }

  const liquidityA = u256MulDiv(amountA, totalSupply, reserveA);
  const liquidityB = u256MulDiv(amountB, totalSupply, reserveB);
  const liquidity = liquidityA < liquidityB ? liquidityA : liquidityB;
  if (liquidity === 0n) throw new RangeError("Deposit mints zero liquidity.");
  return { liquidity, minimumLiquidity: 0n };
}

export function getAmountsForLiquidity(
  liquidity: bigint,
  reserveA: bigint,
  reserveB: bigint,
  totalSupply: bigint,
): { amountA: bigint; amountB: bigint } {
  assertPositive(liquidity, "liquidity");
  assertPositive(reserveA, "reserveA");
  assertPositive(reserveB, "reserveB");
  assertPositive(totalSupply, "totalSupply");
  if (liquidity > totalSupply) {
    throw new RangeError("liquidity cannot exceed totalSupply.");
  }
  return {
    amountA: u256MulDiv(liquidity, reserveA, totalSupply),
    amountB: u256MulDiv(liquidity, reserveB, totalSupply),
  };
}

function assertPositive(value: bigint, name: string): void {
  assertU256(value, name);
  if (value === 0n) throw new RangeError(`${name} must be greater than zero.`);
}

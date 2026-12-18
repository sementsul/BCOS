import assert from "node:assert/strict";
import { test } from "node:test";

import {
  getAmountIn,
  getAmountOut,
  getAmountsForLiquidity,
  getLiquidityMinted,
  MINIMUM_LIQUIDITY,
  quote,
} from "../dist/core.js";

test("constant-product quotes apply the 0.3% fee and round exact-input output down", () => {
  assert.equal(quote(10n, 100n, 200n), 20n);
  const amountOut = getAmountOut(10n, 100n, 200n);
  assert.equal(amountOut, 18n);
  assert.ok(amountOut < 20n);

  const requiredInput = getAmountIn(amountOut, 100n, 200n);
  assert.equal(requiredInput, 10n);
  assert.ok(getAmountOut(requiredInput - 1n, 100n, 200n) < amountOut);
});

test("liquidity math locks the initial minimum and uses the limiting reserve ratio", () => {
  const initial = getLiquidityMinted(1_000_000n, 4_000_000n, 0n, 0n, 0n);
  assert.equal(initial.minimumLiquidity, MINIMUM_LIQUIDITY);
  assert.equal(initial.liquidity, 1_999_000n);

  const subsequent = getLiquidityMinted(500_000n, 1_500_000n, 1_000_000n, 4_000_000n, 2_000_000n);
  assert.equal(subsequent.liquidity, 750_000n);
  assert.deepEqual(
    getAmountsForLiquidity(subsequent.liquidity, 1_500_000n, 6_000_000n, 3_000_000n),
    { amountA: 375_000n, amountB: 1_500_000n },
  );
});

test("AMM arithmetic rejects invalid reserves, zero output liquidity, and overflowing intermediates", () => {
  assert.throws(() => quote(1n, 0n, 1n), /reserveA/);
  assert.throws(() => getAmountIn(1n, 1n, 1n), /less than reserveOut/);
  assert.throws(() => getLiquidityMinted(1n, 1n, 0n, 0n, 0n), /locked minimum/);
  assert.throws(() => getAmountsForLiquidity(2n, 1n, 1n, 1n), /cannot exceed/);
  assert.throws(() => getAmountOut((1n << 256n) - 1n, 1n, 1n), /unsigned 256-bit/);
});

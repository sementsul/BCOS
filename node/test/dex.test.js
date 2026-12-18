import assert from "node:assert/strict";
import { test } from "node:test";

import { BcosDex, StateManager } from "../dist/core.js";

test("DEX runtime adds liquidity and swaps BNB for USDT", () => {
  const state = new StateManager();
  const usdt = "0x1111111111111111111111111111111111111111";
  const pool = "0x2222222222222222222222222222222222222222";
  const provider = "0x3333333333333333333333333333333333333333";
  const buyer = "0x4444444444444444444444444444444444444444";
  const dex = new BcosDex(state, usdt, pool);

  dex.initializePair(usdt, pool);
  dex.mintUsdt(provider, 10_000n);

  const setup = state.beginTransaction();
  setup.setBalance(provider, 2_000n);
  setup.setBalance(buyer, 1_000n);
  setup.commit();

  const liquidity = dex.addLiquidity(provider, 1_000n, 5_000n);
  assert.equal(liquidity.liquidity, 1_236n);
  assert.deepEqual(dex.getReserves(), { reserve0: 1_000n, reserve1: 5_000n });
  assert.equal(dex.usdtBalanceOf(provider), 5_000n);
  assert.equal(dex.usdtBalanceOf(pool), 5_000n);

  const swap = dex.swapExactBnbForUsdt(buyer, 100n);
  assert.equal(swap.amountOut, 453n);
  assert.deepEqual(dex.getReserves(), { reserve0: 1_100n, reserve1: 4_547n });
  assert.equal(dex.usdtBalanceOf(buyer), 453n);
  assert.equal(swap.logs.length, 2);

  const removed = dex.removeLiquidity(provider, liquidity.liquidity);
  assert.equal(removed.amount0, 608n);
  assert.equal(removed.amount1, 2_513n);
});

test("DEX runtime rejects invalid pool and insufficient liquidity operations", () => {
  const state = new StateManager();
  const dex = new BcosDex(
    state,
    "0x5555555555555555555555555555555555555555",
    "0x6666666666666666666666666666666666666666",
  );

  assert.throws(
    () => dex.swapExactBnbForUsdt("0x7777777777777777777777777777777777777777", 1n),
    /zero USDT|reserve/,
  );
  dex.initializePair(
    "0x5555555555555555555555555555555555555555",
    "0x6666666666666666666666666666666666666666",
  );
  dex.mintUsdt("0x7777777777777777777777777777777777777777", 100n);
  assert.throws(
    () => dex.removeLiquidity("0x7777777777777777777777777777777777777777", 1n),
    /supply|liquidity|zero/,
  );
});

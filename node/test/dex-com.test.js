import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  BcosDex,
  createDexRuntime,
  executeComInTransaction,
  functionSelector,
  GasMeter,
  StateManager,
} from "../dist/core.js";

const USDT = "0x1111111111111111111111111111111111111111";
const POOL = "0x2222222222222222222222222222222222222222";
const PROVIDER = "0x3333333333333333333333333333333333333333";
const BUYER = "0x4444444444444444444444444444444444444444";
const ZERO = "0x0000000000000000000000000000000000000000";

function word(value) {
  if (typeof value === "string") return `0x${"0".repeat(24)}${value.slice(2)}`;
  return `0x${value.toString(16).padStart(64, "0")}`;
}

function callData(signature, args = []) {
  const selector = Buffer.from(functionSelector(signature).slice(2), "hex");
  const words = args.map((value) => Buffer.from(word(value).slice(2), "hex"));
  return Uint8Array.from(Buffer.concat([selector, ...words]));
}

function call(transaction, code, dex, contractAddress, sender, calldata) {
  return executeComInTransaction(transaction, code, new GasMeter(1_000_000n), {
    dex,
    call: {
      contractAddress,
      sender,
      origin: sender,
      calldata,
    },
  });
}

test("the USDT contract mints through the exchange and reports the balance", async () => {
  const code = await readFile(new URL("../../contracts/dex/USDT.COM", import.meta.url));
  const state = new StateManager();
  const accounting = new BcosDex(state, USDT, POOL);
  const dex = createDexRuntime(accounting, { authorizedMinters: [PROVIDER] });
  const transaction = state.beginTransaction();

  const mint = call(
    transaction,
    code,
    dex,
    USDT,
    PROVIDER,
    callData("mint(address,uint256)", [PROVIDER, 10_000n]),
  );
  assert.equal(mint.halted, true);
  assert.equal(accounting.usdtBalanceOf(PROVIDER, transaction), 10_000n);
  assert.equal(accounting.usdtTotalSupply(transaction), 10_000n);

  const balance = call(transaction, code, dex, USDT, PROVIDER, callData("balanceOf(address)", [PROVIDER]));
  assert.equal(Buffer.from(balance.returnData).toString("hex"), `${"0".repeat(60)}2710`);

  const supply = call(transaction, code, dex, USDT, PROVIDER, callData("totalSupply()"));
  assert.equal(Buffer.from(supply.returnData).toString("hex"), `${"0".repeat(60)}2710`);

  const decimals = call(transaction, code, dex, USDT, PROVIDER, callData("decimals()"));
  assert.equal(Buffer.from(decimals.returnData).toString("hex"), `${"0".repeat(62)}12`);

  transaction.commit();
});

test("mint reverts when sender is not in authorizedMinters", async () => {
  const code = await readFile(new URL("../../contracts/dex/USDT.COM", import.meta.url));
  const state = new StateManager();
  const accounting = new BcosDex(state, USDT, POOL);
  // Only PROVIDER is authorized; BUYER is not.
  const dex = createDexRuntime(accounting, { authorizedMinters: [PROVIDER] });
  const transaction = state.beginTransaction();

  assert.throws(() => call(
    transaction,
    code,
    dex,
    USDT,
    BUYER,
    callData("mint(address,uint256)", [BUYER, 10_000n]),
  ), /The exchange refused the operation\./);
  // No USDT was minted; BUYER balance and total supply stay 0.
  assert.equal(accounting.usdtBalanceOf(BUYER, transaction), 0n);
  assert.equal(accounting.usdtTotalSupply(transaction), 0n);

  transaction.commit();
});

test("the POOL contract fills the pair, swaps and reports the reserves", async () => {
  const code = await readFile(new URL("../../contracts/dex/POOL.COM", import.meta.url));
  const state = new StateManager();
  const accounting = new BcosDex(state, USDT, POOL);
  const dex = createDexRuntime(accounting);
  const transaction = state.beginTransaction();
  transaction.setBalance(PROVIDER, 1_000_000n);
  transaction.setBalance(BUYER, 1_000n);
  accounting.mintUsdt(PROVIDER, 5_000n, transaction);

  call(transaction, code, dex, POOL, PROVIDER, callData("initialize(address,address)", [ZERO, USDT]));
  call(
    transaction,
    code,
    dex,
    POOL,
    PROVIDER,
    callData("addLiquidity(uint256,uint256)", [1_000n, 5_000n]),
  );
  assert.deepEqual(accounting.getReserves(transaction), { reserve0: 1_000n, reserve1: 5_000n });

  call(transaction, code, dex, POOL, BUYER, callData("swapExactBnbForUsdt(uint256)", [100n]));
  assert.deepEqual(accounting.getReserves(transaction), { reserve0: 1_100n, reserve1: 4_547n });
  assert.equal(accounting.usdtBalanceOf(BUYER, transaction), 453n);

  const reserves = call(transaction, code, dex, POOL, BUYER, callData("getReserves()"));
  assert.equal(reserves.returnData.length, 64);
  assert.equal(
    Buffer.from(reserves.returnData).toString("hex"),
    `${"0".repeat(61)}44c${"0".repeat(60)}11c3`,
  );

  transaction.commit();
});

test("the ROUTER contract sells the token for the native asset", async () => {
  const poolCode = await readFile(new URL("../../contracts/dex/POOL.COM", import.meta.url));
  const routerCode = await readFile(new URL("../../contracts/dex/ROUTER.COM", import.meta.url));
  const ROUTER = "0x5555555555555555555555555555555555555555";
  const state = new StateManager();
  const accounting = new BcosDex(state, USDT, POOL);
  const dex = createDexRuntime(accounting);
  const transaction = state.beginTransaction();
  transaction.setBalance(PROVIDER, 1_000_000n);
  transaction.setBalance(BUYER, 1_000n);
  accounting.mintUsdt(PROVIDER, 5_000n, transaction);

  call(transaction, poolCode, dex, POOL, PROVIDER, callData("initialize(address,address)", [ZERO, USDT]));
  call(
    transaction,
    poolCode,
    dex,
    POOL,
    PROVIDER,
    callData("addLiquidity(uint256,uint256)", [1_000n, 5_000n]),
  );

  // The buyer sells 453 of the token back for the native asset.
  call(transaction, poolCode, dex, POOL, BUYER, callData("swapExactBnbForUsdt(uint256)", [100n]));
  const before = accounting.usdtBalanceOf(BUYER, transaction);
  const router = call(
    transaction,
    routerCode,
    dex,
    ROUTER,
    BUYER,
    callData("swapExactUsdtForBnb(uint256)", [before]),
  );
  assert.equal(router.halted, true);
  const sold = accounting.usdtBalanceOf(BUYER, transaction);
  assert.equal(sold, 0n);
  assert.deepEqual(accounting.getReserves(transaction), { reserve0: 1_001n, reserve1: 5_000n });

  // Without the token the exchange refuses the whole call.
  assert.throws(
    () => call(transaction, routerCode, dex, ROUTER, BUYER, callData("swapExactUsdtForBnb(uint256)", [1n])),
    /exchange refused the operation/,
  );
  assert.deepEqual(accounting.getReserves(transaction), { reserve0: 1_001n, reserve1: 5_000n });
  transaction.commit();
});

test("addLiquidity with skewed ratio caps the excess and returns surplus to provider", async () => {
  const poolCode = await readFile(new URL("../../contracts/dex/POOL.COM", import.meta.url));
  const state = new StateManager();
  const accounting = new BcosDex(state, USDT, POOL);
  const dex = createDexRuntime(accounting);
  const transaction = state.beginTransaction();
  transaction.setBalance(PROVIDER, 1_000_000n);

  accounting.mintUsdt(PROVIDER, 20_000n, transaction);
  call(transaction, poolCode, dex, POOL, PROVIDER, callData("initialize(address,address)", [ZERO, USDT]));

  // ── First deposit: exact 1:5 ratio → reserves (1000, 5000) ──────────────────
  // LP = sqrt(1000·5000) − 1000 = 1236, minLiquidity=1000 locked, supply=2236
  call(transaction, poolCode, dex, POOL, PROVIDER, callData("addLiquidity(uint256,uint256)", [1_000n, 5_000n]));
  assert.deepEqual(accounting.getReserves(transaction), { reserve0: 1_000n, reserve1: 5_000n });
  assert.equal(accounting.usdtBalanceOf(PROVIDER, transaction), 15_000n); // 20000 − 5000

  // ── Case 1 · excess USDT · tries (1000 BNB, 6000 USDT) into (1000, 5000) ──
  // optimalUsdt = quote(1000, 1000, 5000) = 5000  →  6000 > 5000 → cap amount1
  // actual accepted = (1000, 5000);  1000 USDT stays in wallet
  const usdtBefore1 = accounting.usdtBalanceOf(PROVIDER, transaction);
  call(transaction, poolCode, dex, POOL, PROVIDER, callData("addLiquidity(uint256,uint256)", [1_000n, 6_000n]));
  assert.equal(accounting.usdtBalanceOf(PROVIDER, transaction), usdtBefore1 - 5_000n,
    "Surplus 1000 USDT returned; only optimal 5000 deducted");
  assert.deepEqual(accounting.getReserves(transaction), { reserve0: 2_000n, reserve1: 10_000n });
  assert.equal(accounting.lpBalanceOf(PROVIDER, transaction), 1236n + 2236n,
    "LP after case-1 deposit: 1236 (first) + 2236 (second) = 3472");

  // ── Case 2 · excess BNB · tries (1000 BNB, 3000 USDT) into (2000, 10000) ───
  // optimalUsdt = quote(1000, 2000, 10000) = 5000  >  3000 → else branch
  // optimalBnb  = quote(3000, 10000, 2000) = 600   →  actual = (600, 3000);  400 BNB stays in tx value
  const usdtBefore2 = accounting.usdtBalanceOf(PROVIDER, transaction);
  call(transaction, poolCode, dex, POOL, PROVIDER, callData("addLiquidity(uint256,uint256)", [1_000n, 3_000n]));
  assert.equal(accounting.usdtBalanceOf(PROVIDER, transaction), usdtBefore2 - 3_000n,
    "All 3000 USDT accepted; no USDT surplus");
  assert.deepEqual(accounting.getReserves(transaction), { reserve0: 2_600n, reserve1: 13_000n });
  // LP case 2: supply=4472, actual=(600,3000)
  //   min(600·4472/2000, 3000·4472/10000) = min(1341,1341) = 1341
  assert.equal(accounting.lpBalanceOf(PROVIDER, transaction), 1236n + 2236n + 1341n,
    "LP after case-2 deposit: 1236 + 2236 + 1341 = 4813");

  transaction.commit();
});

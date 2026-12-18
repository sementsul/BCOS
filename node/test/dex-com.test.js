import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  createDosNode,
  executeComInTransaction,
  GasMeter,
  StateManager,
  functionSelector,
} from "../dist/core.js";

test("compiled USDT COM returns decimals for the EVM selector", async () => {
  const code = await readFile(new URL("../../contracts/dex/USDT.COM", import.meta.url));
  const node = createDosNode();
  const calldata = Uint8Array.from(Buffer.from(functionSelector("decimals()").slice(2).padEnd(8, "0"), "hex"));
  const result = node.simulateCom(code, {
    call: {
      contractAddress: "0x1111111111111111111111111111111111111111",
      sender: "0x2222222222222222222222222222222222222222",
      origin: "0x2222222222222222222222222222222222222222",
      calldata,
    },
  });

  assert.equal(result.halted, true);
  assert.equal(result.returnData.length, 32);
  assert.equal(result.returnData[31], 18);
});

test("compiled POOL COM initializes generic token addresses in storage", async () => {
  const code = await readFile(new URL("../../contracts/dex/POOL.COM", import.meta.url));
  const state = new StateManager();
  const pool = "0x3333333333333333333333333333333333333333";
  const token0 = "0x4444444444444444444444444444444444444444";
  const token1 = "0x5555555555555555555555555555555555555555";
  const selector = Uint8Array.from(Buffer.from(functionSelector("initialize(address,address)").slice(2), "hex"));
  const calldata = new Uint8Array(68);
  calldata.set(selector, 0);
  calldata.set(Uint8Array.of(...new Array(12).fill(0), ...Uint8Array.from(Buffer.from(token0.slice(2), "hex"))), 16);
  calldata.set(Uint8Array.from(Buffer.from(token1.slice(2), "hex")), 48);

  const transaction = state.beginTransaction();
  const result = executeComInTransaction(
    transaction,
    code,
    new GasMeter(100_000n),
    {
      call: {
        contractAddress: pool,
        sender: "0x6666666666666666666666666666666666666666",
        origin: "0x6666666666666666666666666666666666666666",
        calldata,
      },
    },
  );
  transaction.commit();

  assert.equal(result.halted, true);
  const account = state.getAccount(pool);
  assert.equal(account.storage.size, 2);
  assert.ok([...account.storage.values()].some((value) => value.endsWith(token0.slice(2))));
  assert.ok([...account.storage.values()].some((value) => value.endsWith(token1.slice(2))));
});

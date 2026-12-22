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
const MULTICALL = "0xcA11bde05977b3631167028862bE2a173976CA11";
const PROVIDER = "0x3333333333333333333333333333333333333333";
const BUYER = "0x4444444444444444444444444444444444444444";
// An account that holds no contract: a call to it fails, and the aggregator
// has to mark the call as failed.
const EMPTY = "0x5555555555555555555555555555555555555555";
const ZERO = "0x0000000000000000000000000000000000000000";

// A contract that answers with a thousand bytes, to prove that the answer
// of the aggregator carries a long answer whole.
const LONG_ANSWER = "b80000b9f401bf0004f3abb80002ba0004b9e803cd60";

function word(value) {
  return Buffer.from(value.toString(16).padStart(64, "0"), "hex");
}

function pad(bytes) {
  const padding = (32 - (bytes.length % 32)) % 32;
  return Buffer.concat([bytes, Buffer.alloc(padding)]);
}

/**
 * The standard aggregate3 of Multicall3: an array of the calls, every call
 * carries the address, the flag of the failure and the call data.
 */
function encodeAggregate3(calls) {
  const head = [];
  const body = [];
  let offset = calls.length * 32;
  for (const call of calls) {
    head.push(word(BigInt(offset)));
    const element = Buffer.concat([
      word(BigInt(call.target)),
      word(call.allowFailure ? 1n : 0n),
      word(0x60n),
      word(BigInt(call.data.length)),
      pad(call.data),
    ]);
    body.push(element);
    offset += element.length;
  }
  return Buffer.concat([
    Buffer.from(functionSelector("aggregate3((address,bool,bytes)[])").slice(2), "hex"),
    word(0x20n),
    word(BigInt(calls.length)),
    ...head,
    ...body,
  ]);
}

/**
 * The answer of the aggregator: an array of the results, every result
 * carries the flag of the call and the bytes it returned.
 */
function decodeResults(answer) {
  answer = Buffer.from(answer);
  const count = Number(BigInt(`0x${answer.subarray(32, 64).toString("hex")}`));
  const results = [];
  for (let index = 0; index < count; index += 1) {
    const head = 64 + index * 32;
    const offset = Number(BigInt(`0x${answer.subarray(head + 30, head + 32).toString("hex")}`));
    const tuple = 64 + offset;
    const success = answer[tuple + 31];
    const length = Number(BigInt(`0x${answer.subarray(tuple + 94, tuple + 96).toString("hex")}`));
    results.push({ success, data: answer.subarray(tuple + 96, tuple + 96 + length) });
  }
  return results;
}

function callData(signature, args = []) {
  const selector = Buffer.from(functionSelector(signature).slice(2), "hex");
  const words = args.map((value) => Buffer.from(word(value).slice(2), "hex"));
  return Uint8Array.from(Buffer.concat([selector, ...words]));
}

/** The word at the given index of an answer, as a number. */
function answerWord(data, index) {
  return BigInt(`0x${Buffer.from(data).subarray(index * 32, index * 32 + 32).toString("hex")}`);
}

async function fixture() {
  const state = new StateManager();
  const accounting = new BcosDex(state, USDT, POOL);
  const dex = createDexRuntime(accounting);

  const deploy = state.beginTransaction();
  deploy.setCode(USDT, await readFile(new URL("../../contracts/dex/USDT.COM", import.meta.url)));
  deploy.setCode(POOL, await readFile(new URL("../../contracts/dex/POOL.COM", import.meta.url)));
  deploy.setCode(MULTICALL, await readFile(new URL("../../contracts/dex/MULTICALL.COM", import.meta.url)));
  deploy.setCode(BUYER, Buffer.from(LONG_ANSWER, "hex"));
  deploy.commit();

  const setup = state.beginTransaction();
  setup.setBalance(PROVIDER, 1_000_000n);
  accounting.mintUsdt(PROVIDER, 5_000n, setup);
  accounting.initializePair(ZERO, USDT, setup);
  accounting.addLiquidity(PROVIDER, 1_000n, 5_000n, setup);
  setup.commit();

  const code = await readFile(new URL("../../contracts/dex/MULTICALL.COM", import.meta.url));
  const aggregate = (calls) => {
    const transaction = state.beginTransaction();
    const gas = new GasMeter(5_000_000n);
    const result = executeComInTransaction(transaction, code, gas, {
      dex,
      call: {
        calldata: encodeAggregate3(calls),
        contractAddress: MULTICALL,
        sender: BUYER,
        origin: BUYER,
        value: 0n,
        blockNumber: 1n,
        timestamp: 1n,
      },
    });
    transaction.rollback();
    return { ...result, gas: gas.used };
  };
  return { aggregate, accounting };
}

test("the MULTICALL contract answers the calls of a bot", async () => {
  const { aggregate } = await fixture();
  const { returnData } = aggregate([
    { target: POOL, allowFailure: true, data: callData("getReserves()") },
    { target: USDT, allowFailure: true, data: callData("balanceOf(address)", [PROVIDER]) },
    { target: POOL, allowFailure: true, data: callData("token0()") },
  ]);
  const results = decodeResults(returnData);
  assert.equal(results.length, 3);
  assert.equal(results[0].success, 1);
  assert.equal(results[0].data.length, 64);
  assert.equal(answerWord(results[0].data, 0), 1_000n);
  assert.equal(answerWord(results[0].data, 1), 5_000n);
  assert.equal(results[1].success, 1);
  // Liquidity took the whole balance of the provider.
  assert.equal(answerWord(results[1].data, 0), 0n);
  assert.equal(results[2].success, 1);
  assert.equal(answerWord(results[2].data, 0), 0n);
});

test("the MULTICALL contract goes on with the batch when one call fails", async () => {
  const { aggregate } = await fixture();
  const calls = [];
  for (let index = 0; index < 15; index += 1) {
    calls.push({ target: POOL, allowFailure: true, data: callData("getReserves()") });
  }
  // The sixteenth call fails, and the flag of the failure lets the batch go on.
  calls.push({ target: EMPTY, allowFailure: true, data: callData("getReserves()") });
  const { returnData } = aggregate(calls);
  const results = decodeResults(returnData);
  assert.equal(results.length, 16);
  assert.equal(results.slice(0, 15).every((result) => result.success === 1), true);
  assert.equal(results[15].success, 0);
  assert.equal(results[15].data.length, 0);
});

test("the MULTICALL contract marks a failed call and keeps the rest of the batch", async () => {
  const { aggregate } = await fixture();
  const { returnData } = aggregate([
    { target: POOL, allowFailure: true, data: callData("getReserves()") },
    { target: EMPTY, allowFailure: true, data: callData("getReserves()") },
    { target: POOL, allowFailure: true, data: callData("getReserves()") },
  ]);
  const results = decodeResults(returnData);
  assert.equal(results.length, 3);
  assert.equal(results[0].success, 1);
  assert.equal(results[1].success, 0);
  assert.equal(results[1].data.length, 0);
  assert.equal(results[2].success, 1);
});

test("the MULTICALL contract fails as a whole when the failure is not allowed", async () => {
  const { aggregate } = await fixture();
  const { returnData } = aggregate([
    { target: EMPTY, allowFailure: false, data: callData("getReserves()") },
  ]);
  assert.equal(returnData.length, 0);
});

test("the MULTICALL contract carries a long answer whole", async () => {
  const { aggregate } = await fixture();
  const { returnData } = aggregate([
    { target: BUYER, allowFailure: true, data: callData("noSuchFunction()") },
  ]);
  const results = decodeResults(returnData);
  assert.equal(results.length, 1);
  assert.equal(results[0].success, 1);
  assert.equal(results[0].data.length, 1000);
});

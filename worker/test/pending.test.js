import assert from "node:assert/strict";
import { test } from "node:test";

import { handleRequest } from "../dist/index.js";

// A short EIP-1559 envelope signed by the well-known development account
// 0x70997970c51812dc3a010c7d01b50e0d17dc79c8 for the logical chain 8086.
const SENDER = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";
const ENVELOPE = "0x02f86d82808680843b9aca008477359400830186a09433333333333333333333333333333333333333338080c080a09508f3a0e4b3ee25e7d7ee3c1200f84bb968350f4c0359209f0c1644d395ff32a02aad8046ebc58959f7a94cd987c649f93ca746e87086462379afbda868395331";

function createEnv(overrides = {}) {
  const pending = new Map();
  const accounts = new Map([[SENDER, { balance: "1000000000000000000", nonce: "0", code: "0x" }]]);
  const db = {
    prepare(query) {
      return {
        values: [],
        bind(...values) {
          this.values = values;
          return this;
        },
        async first() {
          if (query.includes("FROM derived_state_meta")) return { logical_block_number: 1 };
          if (query === "SELECT nonce, balance FROM accounts WHERE address = ?") {
            return accounts.get(this.values[0]) ?? null;
          }
          throw new Error(`Unexpected SQL in pending test: ${query}`);
        },
        async all() {
          if (query.includes("FROM pending_transactions")) {
            return {
              results: Array.from(pending.values()).slice(0, this.values[0] ?? 50),
            };
          }
          throw new Error(`Unexpected SQL in pending test: ${query}`);
        },
        async run() {
          if (query.startsWith("INSERT INTO pending_transactions")) {
            const [hash, sender, recipient, nonce, gasLimit, maxFee, maxPriority, gasPrice, value, input, envelope, receivedAt] = this.values;
            if (!pending.has(hash)) {
              pending.set(hash, { hash, sender, recipient, nonce, gasLimit, maxFee, maxPriority, gasPrice, value, input, envelope, receivedAt });
            }
            return {};
          }
          throw new Error(`Unexpected SQL in pending test: ${query}`);
        },
      };
    },
  };
  return {
    DB: db,
    BCOS_LOGICAL_CHAIN_ID: "32902",
    BCOS_LOGICAL_SIGNERS: SENDER,
    ...overrides,
  };
}

async function rpc(env, request) {
  return handleRequest(new Request("https://bcos.test/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  }), env);
}

test("eth_sendRawTransaction queues a valid signed envelope for the relayer", async () => {
  const env = createEnv();
  const sent = await rpc(env, {
    jsonrpc: "2.0",
    id: 1,
    method: "eth_sendRawTransaction",
    params: [ENVELOPE],
  });
  const body = await sent.json();
  assert.equal(body.error, undefined);
  assert.match(body.result, /^0x[0-9a-f]{64}$/);

  const pending = await rpc(env, {
    jsonrpc: "2.0",
    id: 2,
    method: "bcos_getPendingTransactions",
    params: {},
  });
  const queued = (await pending.json()).result.transactions;
  assert.equal(queued.length, 1);
  assert.equal(queued[0].hash, body.result);
  assert.equal(queued[0].from, SENDER);
  assert.equal(queued[0].envelope, ENVELOPE);
});

test("eth_sendRawTransaction rejects an envelope for another chain", async () => {
  const env = createEnv();
  // A legacy envelope protected for chain 97.
  const foreign = "0xf8646344773594008252089411111111111111111111111111111111111111117b8081e6a0f31aa0defcbf9b0cc7cfc94c3e2004851563d3dee43ba99e76bc6716f1506ffda00e5d7fffb651da695d383767d8656de08765525175ce0a839e948904b749e39c";
  const response = await rpc(env, {
    jsonrpc: "2.0",
    id: 1,
    method: "eth_sendRawTransaction",
    params: [foreign],
  });
  const body = await response.json();
  assert.equal(body.error.code, -32000);
});

test("eth_sendRawTransaction rejects a nonce that does not match the chain", async () => {
  const env = createEnv();
  // A correctly signed envelope for the same account, but with nonce 1
  // while the chain expects nonce 0.
  const stale = "0x02f86d82808601843b9aca008477359400830186a09433333333333333333333333333333333333333338080c001a0211df10dea1d73b392f90f33a76508ba4df425624809e9c66f0d47b911e3c0e9a0418ddbc99847a415e962ad56a05978e451279e2a55552115b9d0798ae19fa7f0";
  const response = await rpc(env, {
    jsonrpc: "2.0",
    id: 1,
    method: "eth_sendRawTransaction",
    params: [stale],
  });
  const body = await response.json();
  assert.equal(body.error.code, -32000);
});

test("eth_sendRawTransaction rejects a sender outside the logical chain", async () => {
  const env = createEnv({ BCOS_LOGICAL_SIGNERS: "0x1111111111111111111111111111111111111111" });
  const response = await rpc(env, {
    jsonrpc: "2.0",
    id: 1,
    method: "eth_sendRawTransaction",
    params: [ENVELOPE],
  });
  const body = await response.json();
  assert.equal(body.error.code, -32000);
});

test("the signer list of * opens the chain to any sender", async () => {
  // The admission decision: a closed list is the default, * makes the
  // network public. The worker validates the envelope of any signer then.
  const env = createEnv({ BCOS_LOGICAL_SIGNERS: "*" });
  const response = await rpc(env, {
    jsonrpc: "2.0",
    id: 1,
    method: "eth_sendRawTransaction",
    params: [ENVELOPE],
  });
  const body = await response.json();
  assert.equal(body.error, undefined);
  assert.match(body.result, /^0x[0-9a-f]{64}$/);
});

test("eth_sendRawTransaction refuses a sender with no account on the chain", async () => {
  // The replay rejects the envelope of an account that does not exist, so
  // the relayer must not pay the BSC carrier gas for it.
  const env = createEnv({ BCOS_LOGICAL_SIGNERS: "*" });
  const accounts = new Map();
  const db = env.DB;
  env.DB = {
    prepare: (query) => {
      const statement = db.prepare(query);
      if (query.includes("FROM accounts")) {
        statement.first = async () => null;
      }
      return statement;
    },
  };
  const response = await rpc(env, {
    jsonrpc: "2.0",
    id: 1,
    method: "eth_sendRawTransaction",
    params: [ENVELOPE],
  });
  const body = await response.json();
  assert.equal(body.error.code, -32000);
  assert.match(body.error.message, /no account on the chain/);
});

test("eth_sendRawTransaction refuses a gas price below the base fee", async () => {
  // Signed for chain 32902, nonce 0, with maxFeePerGas 1,000,000 wei: below
  // the 1 gwei base fee of the replay, so the chain would reject it.
  const lowFee = "0x02f86b82808680830f4240830f4240830186a09433333333333333333333333333333333333333338080c080a082c92f8798afffe509e4d55c1ea61bf72a49162ea707c9b528a0fd85f1614c50a0098ac9bf71af38ec182024d2f6ddf64e8c599bfff72c03f32f42e86d5f87c373";
  const env = createEnv();
  const response = await rpc(env, {
    jsonrpc: "2.0",
    id: 1,
    method: "eth_sendRawTransaction",
    params: [lowFee],
  });
  const body = await response.json();
  assert.equal(body.error.code, -32000);
  assert.match(body.error.message, /below the base fee/);
});

test("net_version and eth_syncing answer the way a wallet expects", async () => {
  const env = createEnv();
  const net = await (await rpc(env, { jsonrpc: "2.0", id: 1, method: "net_version", params: [] })).json();
  assert.equal(net.result, "32902");
  const syncing = await (await rpc(env, { jsonrpc: "2.0", id: 2, method: "eth_syncing", params: [] })).json();
  assert.equal(syncing.result, false);
});

test("the fee methods answer the fee of the logical chain, not of BSC", async () => {
  // The base fee of the replay is 1 gwei. A price below it produces an
  // envelope that the chain rejects, so the worker must not forward the
  // 0.05 gwei of BSC.
  const env = createEnv();
  const gasPrice = await (await rpc(env, { jsonrpc: "2.0", id: 1, method: "eth_gasPrice", params: [] })).json();
  assert.equal(gasPrice.result, "0x77359400"); // 2 gwei
  const priority = await (await rpc(env, { jsonrpc: "2.0", id: 2, method: "eth_maxPriorityFeePerGas", params: [] })).json();
  assert.equal(priority.result, "0x3b9aca00"); // 1 gwei
  const history = await (await rpc(env, {
    jsonrpc: "2.0",
    id: 3,
    method: "eth_feeHistory",
    params: ["0x2", "latest", [25, 75]],
  })).json();
  assert.equal(history.result.baseFeePerGas.length, 3);
  assert.equal(history.result.reward.length, 2);
  assert.equal(history.result.reward[0][0], "0x3b9aca00");
});

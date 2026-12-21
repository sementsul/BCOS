import assert from "node:assert/strict";
import { test } from "node:test";

import { handleRequest } from "../dist/index.js";

function createEnv(accounts = new Map(), storage = new Map(), inboxTransactions = new Map()) {
  const db = {
    prepare(query) {
      return {
        values: [],
        bind(...values) {
          this.values = values;
          return this;
        },
        async first() {
          if (query.includes("FROM inbox_events")) {
            return inboxTransactions.get(this.values[0]) ?? null;
          }
          if (query === "SELECT balance FROM accounts WHERE address = ?") {
            return accounts.get(this.values[0]) ?? null;
          }
          if (query === "SELECT nonce FROM accounts WHERE address = ?") {
            return accounts.get(this.values[0]) ?? null;
          }
          if (query === "SELECT code FROM accounts WHERE address = ?") {
            return accounts.get(this.values[0]) ?? null;
          }
          if (query === "SELECT value FROM contract_storage WHERE address = ? AND slot = ?") {
            return storage.get(`${this.values[0]}:${this.values[1]}`) ?? null;
          }
          throw new Error(`Unexpected SQL in Worker test: ${query}`);
        },
      };
    },
  };
  return { DB: db, BCOS_LOGICAL_CHAIN_ID: "97" };
}

async function rpc(env, request) {
  return handleRequest(new Request("https://bcos.test/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  }), env);
}

test("Worker reports the logical chain ID and forwards settlement calls", async () => {
  const env = { ...createEnv(), BCOS_LOGICAL_CHAIN_ID: "8086", BSC_RPC_URL: "https://bsc-rpc.example/" };

  const chainId = await (await rpc(env, { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] })).json();
  assert.equal(chainId.result, "0x1f96");

  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const result = await (await rpc(env, {
      jsonrpc: "2.0",
      id: 2,
      method: "eth_call",
      params: [{ to: "0x" + "22".repeat(20), data: "0x1234" }, "latest"],
    })).json();
    assert.equal(result.result, "0x");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://bsc-rpc.example/");
    assert.equal(calls[0].body.method, "eth_call");
    assert.equal(calls[0].body.params[0].to, "0x" + "22".repeat(20));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Worker serves read-only Ethereum account methods from D1", async () => {
  const address = "0x1111111111111111111111111111111111111111";
  const slot = `0x${"0".repeat(63)}1`;
  const accounts = new Map([[address, {
    balance: "123",
    nonce: "2",
    code: "0x90f4",
  }]]);
  const storage = new Map([[`${address}:${slot}`, { value: `0x${"a".repeat(64)}` }]]);
  const env = createEnv(accounts, storage);
  const calls = [
    { method: "eth_getBalance", params: [address, "latest"], result: "0x7b" },
    { method: "eth_getTransactionCount", params: [address, "latest"], result: "0x2" },
    { method: "eth_getCode", params: [address, "latest"], result: "0x90f4" },
    {
      method: "eth_getStorageAt",
      params: [address, "0x1", "latest"],
      result: `0x${"a".repeat(64)}`,
    },
    {
      method: "eth_getStorageAt",
      params: [address, `0x${"0".repeat(63)}1`, "latest"],
      result: `0x${"a".repeat(64)}`,
    },
  ];

  for (const [id, call] of calls.entries()) {
    const response = await rpc(env, { jsonrpc: "2.0", id, ...call });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      jsonrpc: "2.0",
      id,
      result: call.result,
    });
  }
});

test("Worker runs the portable COM subset and rejects unsupported EVM calls", async () => {
  const env = createEnv();
  const simulation = await rpc(env, {
    jsonrpc: "2.0",
    id: 1,
    method: "bcos_simulateCom",
    params: { code: "0xb83412f4", gasLimit: "0x2" },
  });
  const simulationBody = await simulation.json();
  assert.equal(simulationBody.result.registers.ax, "0x1234");
  assert.equal(simulationBody.result.gasUsed, "0x2");

  const unsupported = await rpc(env, {
    jsonrpc: "2.0",
    id: 2,
    method: "eth_sendRawTransaction",
    params: ["0x"],
  });
  assert.deepEqual(await unsupported.json(), {
    jsonrpc: "2.0",
    id: 2,
    error: { code: -32601, message: "Method not found" },
  });
});

test("Worker decodes confirmed envelopes and distinguishes the logical sender from carrier submitter", async () => {
  const raw = "0xf8648084773594008252089411111111111111111111111111111111111111117b8081e6a0f31aa0defcbf9b0cc7cfc94c3e2004851563d3dee43ba99e76bc6716f1506ffda00e5d7fffb651da695d383767d8656de08765525175ce0a839e948904b749e39c";
  const logicalHash = "0x19da34960e8508584f73727465b674d95c025fe0214df3e19623e0265431aee2";
  const event = {
    transaction_hash: `0x${"a".repeat(64)}`,
    log_index: 3,
    block_number: 50,
    block_hash: `0x${"b".repeat(64)}`,
    event_data: JSON.stringify({
      sender: "0x2222222222222222222222222222222222222222",
      envelope: raw,
    }),
  };
  const env = createEnv(new Map(), new Map(), new Map([[logicalHash, event]]));
  const response = await rpc(env, {
    jsonrpc: "2.0",
    id: 1,
    method: "bcos_getDecodedTransaction",
    params: { hash: logicalHash },
  });
  const body = await response.json();

  assert.equal(body.result.hash, logicalHash);
  assert.equal(body.result.chainId, "0x61");
  assert.equal(body.result.from, "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
  assert.equal(body.result.to, "0x1111111111111111111111111111111111111111");
  assert.equal(body.result.value, "0x7b");
  assert.equal(body.result.carrier.submitter, "0x2222222222222222222222222222222222222222");
  assert.equal(body.result.carrier.blockNumber, "0x32");

  const mismatchedChain = await rpc({ ...env, BCOS_LOGICAL_CHAIN_ID: "56" }, {
    jsonrpc: "2.0",
    id: 2,
    method: "bcos_getDecodedTransaction",
    params: { hash: logicalHash },
  });
  assert.equal((await mismatchedChain.json()).error.code, -32000);
});

test("Worker validates block tags and request size", async () => {
  const invalid = await rpc(createEnv(), {
    jsonrpc: "2.0",
    id: 1,
    method: "eth_getBalance",
    params: ["0x1111111111111111111111111111111111111111", "earliest"],
  });
  assert.deepEqual(await invalid.json(), {
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32602, message: "Only the latest indexed state is available." },
  });

  const largeRequest = new Request("https://bcos.test/", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "x", data: "x".repeat(1_048_600) }),
  });
  const oversized = await handleRequest(largeRequest, createEnv());
  assert.equal(oversized.status, 413);
});

test("Worker rejects non-POST and unknown paths", async () => {
  const env = createEnv();
  assert.equal((await handleRequest(new Request("https://bcos.test/"), env)).status, 405);
  assert.equal((await handleRequest(new Request("https://bcos.test/else", { method: "POST" }), env)).status, 404);
});

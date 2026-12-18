import assert from "node:assert/strict";
import { test } from "node:test";

import { handleRequest } from "../dist/index.js";

function createEnv(accounts = new Map(), storage = new Map()) {
  const db = {
    prepare(query) {
      return {
        values: [],
        bind(...values) {
          this.values = values;
          return this;
        },
        async first() {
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
  return { DB: db };
}

async function rpc(env, request) {
  return handleRequest(new Request("https://bcos.test/", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(request),
  }), env);
}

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

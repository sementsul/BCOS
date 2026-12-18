import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";

import { createLocalRpcServer } from "../dist/local-rpc.js";
import { StateManager } from "../dist/state.js";

async function startTestServer(options) {
  const server = createLocalRpcServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected an IP socket address.");
  }
  return { server, url: `http://127.0.0.1:${address.port}/` };
}

test("local JSON-RPC executes a COM subset and returns metered results", async (t) => {
  const { server, url } = await startTestServer();
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "bcos_simulateCom",
      params: { code: "0xb83412f4", gasLimit: "0x3" },
    }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    jsonrpc: "2.0",
    id: 1,
    result: {
      halted: true,
      instructionCount: 2,
      gasUsed: "0x2",
      registers: {
        ax: "0x1234",
        bx: "0x0",
        cx: "0x0",
        dx: "0x0",
        si: "0x0",
        di: "0x0",
        bp: "0x0",
        sp: "0xfffe",
        cs: "0x1000",
        ds: "0x1000",
        es: "0x1000",
        ss: "0x1000",
        ip: "0x104",
      },
    },
  });
});

test("local RPC reports JSON-RPC errors and omits notification responses", async (t) => {
  const { server, url } = await startTestServer();
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const methodResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "x", method: "eth_chainId" }),
  });
  assert.deepEqual(await methodResponse.json(), {
    jsonrpc: "2.0",
    id: "x",
    error: { code: -32601, message: "Method not found" },
  });

  const notificationResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "bcos_simulateCom", params: { code: "0xf4" } }),
  });
  assert.equal(notificationResponse.status, 204);
  assert.equal(await notificationResponse.text(), "");
});

test("local RPC serves read-only account methods from an injected state", async (t) => {
  const state = new StateManager();
  const account = "0x1111111111111111111111111111111111111111";
  const slot = `0x${"0".repeat(63)}1`;
  const transaction = state.beginTransaction();
  transaction.setBalance(account, 123n);
  transaction.setNonce(account, 2n);
  transaction.setCode(account, Uint8Array.from([0x90, 0xf4]));
  transaction.setStorage(account, slot, `0x${"a".repeat(64)}`);
  transaction.commit();

  const { server, url } = await startTestServer({ state });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const requests = [
    { method: "eth_getBalance", params: [account, "latest"], result: "0x7b" },
    { method: "eth_getTransactionCount", params: [account, "latest"], result: "0x2" },
    { method: "eth_getCode", params: [account, "latest"], result: "0x90f4" },
    {
      method: "eth_getStorageAt",
      params: [account, "0x1", "latest"],
      result: `0x${"a".repeat(64)}`,
    },
  ];

  for (const [index, item] of requests.entries()) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: index,
        method: item.method,
        params: item.params,
      }),
    });
    assert.deepEqual(await response.json(), {
      jsonrpc: "2.0",
      id: index,
      result: item.result,
    });
  }
});

test("local RPC rejects invalid parameters and oversized request bodies", async (t) => {
  const { server, url } = await startTestServer({ maxBodyBytes: 512 });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const invalidResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "bcos_simulateCom",
      params: { code: "0xf4", gasLimit: "00" },
    }),
  });
  assert.deepEqual(await invalidResponse.json(), {
    jsonrpc: "2.0",
    id: 2,
    error: { code: -32602, message: "gasLimit must be a canonical 0x-prefixed hex quantity." },
  });

  const oversizedResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "x", data: "x".repeat(600) }),
  });
  assert.equal(oversizedResponse.status, 413);
});

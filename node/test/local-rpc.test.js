import assert from "node:assert/strict";
import { once } from "node:events";
import { createHmac } from "node:crypto";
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
        flags: "0x202",
      },
    },
  });
});

test("local RPC returns the deterministic state root", async (t) => {
  const state = new StateManager();
  const transaction = state.beginTransaction();
  transaction.setBalance("0x1111111111111111111111111111111111111111", 1n);
  transaction.commit();
  const expected = state.getStateRoot();
  const { server, url } = await startTestServer({ state });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "bcos_getStateRoot" }),
  });
  assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 1, result: expected });
});

test("local RPC reports JSON-RPC errors and omits notification responses", async (t) => {
  const { server, url } = await startTestServer();
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const methodResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "x", method: "eth_unknownMethod" }),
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
    {
      method: "eth_getStorageAt",
      params: [account, `0x${"0".repeat(63)}1`, "latest"],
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

test("eth_call executes stored COM code and eth_estimateGas reports its local cost", async (t) => {
  const state = new StateManager();
  const contract = "0x3333333333333333333333333333333333333333";
  const code = Uint8Array.from(Buffer.from("b401ba0002b90400cd60b402ba0002b90400cd60", "hex"));
  const setup = state.beginTransaction();
  setup.setCode(contract, code);
  setup.commit();

  const { server, url } = await startTestServer({ state });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const params = [
    { to: contract, data: "0xdeadbeef" },
    "latest",
  ];
  const callResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params }),
  });
  assert.deepEqual(await callResponse.json(), {
    jsonrpc: "2.0",
    id: 1,
    result: "0xdeadbeef",
  });

  const estimateResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "eth_estimateGas", params }),
  });
  const estimate = await estimateResponse.json();
  assert.equal(estimate.jsonrpc, "2.0");
  assert.equal(estimate.id, 2);
  assert.ok(BigInt(estimate.result) > 21_000n);
  assert.equal(state.revision, 1);
});

test("eth_call executes nested COM calls with isolated caller context", async (t) => {
  const state = new StateManager();
  const parent = "0x3333333333333333333333333333333333333333";
  const child = "0x4444444444444444444444444444444444444444";
  const parentCode = Uint8Array.from(Buffer.from(
    "b80009be0002ba2002bb4002b90400bd0400bf0003cd60b402ba0003b90400cd60",
    "hex",
  ));
  const childCode = Uint8Array.from(Buffer.from(
    "b401ba0002b90400cd60b402ba0002b90400cd60",
    "hex",
  ));
  const setup = state.beginTransaction();
  setup.setCode(parent, parentCode);
  setup.setCode(child, childCode);
  setup.commit();

  const baseSnapshot = new Uint8Array(1_048_576);
  baseSnapshot.set(Buffer.from(child.slice(2), "hex"), 0x10200);
  baseSnapshot.set(Buffer.from("deadbeef", "hex"), 0x10240);
  const { server, url } = await startTestServer({ state, baseSnapshot });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_call",
      params: [{ to: parent }, "latest"],
    }),
  });
  assert.deepEqual(await response.json(), {
    jsonrpc: "2.0",
    id: 1,
    result: "0xdeadbeef",
  });
  assert.equal(state.revision, 1);
});

test("local RPC executes a signed transfer and exposes its block, transaction, and receipt", async (t) => {
  const state = new StateManager();
  const sender = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
  const recipient = "0x1111111111111111111111111111111111111111";
  const feeRecipient = "0x0000000000000000000000000000000000000001";
  const setup = state.beginTransaction();
  setup.setBalance(sender, 1_000_000_000_000_000_000n);
  setup.commit();

  const { server, url } = await startTestServer({ state, chainId: 97n });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const request = async (id, method, params) => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return response.json();
  };
  const raw = "0xf8648084773594008252089411111111111111111111111111111111111111117b8081e6a0f31aa0defcbf9b0cc7cfc94c3e2004851563d3dee43ba99e76bc6716f1506ffda00e5d7fffb651da695d383767d8656de08765525175ce0a839e948904b749e39c";
  const expectedHash = "0x19da34960e8508584f73727465b674d95c025fe0214df3e19623e0265431aee2";

  assert.deepEqual(await request(1, "eth_chainId", []), {
    jsonrpc: "2.0", id: 1, result: "0x61",
  });
  assert.deepEqual(await request(2, "eth_sendRawTransaction", [raw]), {
    jsonrpc: "2.0", id: 2, result: expectedHash,
  });
  assert.equal(state.getNonce(sender), 1n);
  assert.equal(state.getBalance(recipient), 123n);
  assert.equal(state.getBalance(feeRecipient), 42_000_000_000_000n);
  assert.deepEqual(await request(3, "eth_blockNumber", []), {
    jsonrpc: "2.0", id: 3, result: "0x1",
  });

  const receipt = await request(4, "eth_getTransactionReceipt", [expectedHash]);
  assert.equal(receipt.result.status, "0x1");
  assert.equal(receipt.result.transactionHash, expectedHash);
  assert.equal(receipt.result.blockNumber, "0x1");
  assert.equal(receipt.result.logs.length, 0);

  const transaction = await request(5, "eth_getTransactionByHash", [expectedHash]);
  assert.equal(transaction.result.from, sender);
  assert.equal(transaction.result.to, recipient);
  assert.equal(transaction.result.value, "0x7b");

  const block = await request(6, "eth_getBlockByNumber", ["latest", false]);
  assert.deepEqual(block.result.transactions, [expectedHash]);
  assert.equal(block.result.hash, receipt.result.blockHash);
  assert.equal((await request(15, "eth_getBlockTransactionCountByHash", [
    block.result.hash,
  ])).result, "0x1");
  assert.equal((await request(16, "eth_getTransactionByBlockNumberAndIndex", [
    "0x1",
    "0x0",
  ])).result.hash, expectedHash);
  assert.deepEqual(await request(17, "eth_syncing", []), {
    jsonrpc: "2.0", id: 17, result: false,
  });
  const feeHistory = await request(18, "eth_feeHistory", ["0x1", "latest", [0, 50, 100]]);
  assert.deepEqual(feeHistory, {
    jsonrpc: "2.0",
    id: 18,
    result: {
      oldestBlock: "0x1",
      baseFeePerGas: ["0x3b9aca00", "0x3b9aca00"],
      gasUsedRatio: [0.0007],
      reward: [["0x3b9aca00", "0x3b9aca00", "0x3b9aca00"]],
    },
  });
  const invalidPercentiles = await request(19, "eth_feeHistory", ["0x1", "latest", [50, 25]]);
  assert.equal(invalidPercentiles.error.code, -32602);
  assert.deepEqual(await request(7, "eth_getLogs", [{ fromBlock: "0x0", toBlock: "latest" }]), {
    jsonrpc: "2.0", id: 7, result: [],
  });

  const deploymentRaw = "0xf865018477359400830186a0808094b401ba0002b90400cd60b402ba0002b90400cd6081e6a08dfb2db391419f4a263f365f5a017854bd923885461d9ab7f056d29c4d571474a03e14a99a45305b8c87af89a1b2b9679a005703cac522b08b39f8fa02bf42ef32";
  const deployedAddress = "0x2946259e0334f33a064106302415ad3391bed384";
  const deploymentResult = await request(8, "eth_sendRawTransaction", [deploymentRaw]);
  assert.match(deploymentResult.result, /^0x[0-9a-f]{64}$/);
  const deploymentReceipt = await request(
    9,
    "eth_getTransactionReceipt",
    [deploymentResult.result],
  );
  assert.equal(deploymentReceipt.result.status, "0x1");
  assert.equal(deploymentReceipt.result.contractAddress, deployedAddress);

  const callRaw = "0x02f86f6102843b9aca008477359400830186a0942946259e0334f33a064106302415ad3391bed3848084deadbeefc001a052b715ea9c2cf9cc97c80ca9e34685ae368c9984687c46bd28ca9853b9022f32a04e3636fe7ae51403947e16685df1f963791682356b13c20ed2ec3d92e36b5fca";
  const callResult = await request(10, "eth_sendRawTransaction", [callRaw]);
  const callReceipt = await request(11, "eth_getTransactionReceipt", [callResult.result]);
  assert.equal(callReceipt.result.status, "0x1");
  assert.equal(callReceipt.result.gasUsed, "0x527a");
  assert.deepEqual(await request(12, "eth_getCode", [deployedAddress, "latest"]), {
    jsonrpc: "2.0",
    id: 12,
    result: "0xb401ba0002b90400cd60b402ba0002b90400cd60",
  });
  assert.deepEqual(await request(13, "eth_call", [
    { to: deployedAddress, data: "0xcafebabe" },
    "latest",
  ]), {
    jsonrpc: "2.0",
    id: 13,
    result: "0xcafebabe",
  });

  const duplicate = await request(14, "eth_sendRawTransaction", [raw]);
  assert.equal(duplicate.error.code, -32000);
  assert.match(duplicate.error.message, /already been included/);
});

test("local RPC initializes development balances from genesis allocations", async (t) => {
  const account = "0x5555555555555555555555555555555555555555";
  const { server, url } = await startTestServer({
    chainId: 32902n,
    allocations: { [account]: 123_456n },
  });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getBalance",
      params: [account, "latest"],
    }),
  });
  assert.deepEqual(await response.json(), {
    jsonrpc: "2.0",
    id: 1,
    result: "0x1e240",
  });
});

test("local transaction receipts and eth_getLogs preserve DOS event topics", async (t) => {
  const state = new StateManager();
  const sender = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
  const contract = "0x6666666666666666666666666666666666666666";
  const topic = `0x${"a".repeat(64)}`;
  const setup = state.beginTransaction();
  setup.setBalance(sender, 1_000_000_000_000_000_000n);
  setup.setCode(
    contract,
    Uint8Array.from(Buffer.from("b40abe0002ba4002b90000cd60f4", "hex")),
  );
  setup.commit();
  const baseSnapshot = new Uint8Array(1_048_576);
  baseSnapshot[0x10200] = 1;
  baseSnapshot.set(Buffer.from(topic.slice(2), "hex"), 0x10201);

  const { server, url } = await startTestServer({ state, chainId: 97n, baseSnapshot });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const raw = "0x02f86b6180843b9aca008477359400830186a09466666666666666666666666666666666666666668080c001a0514c61e0171d5dc800252f9e4dd171e0b5f470c294277d3ae1f26db5bf54ca6aa04383c06e356a13e27c8155fc34171330cf5d7a1d25ee35f23e5da726be9366d3";

  const submitted = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_sendRawTransaction",
      params: [raw],
    }),
  });
  const result = await submitted.json();
  const receiptResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "eth_getTransactionReceipt",
      params: [result.result],
    }),
  });
  const receipt = (await receiptResponse.json()).result;
  assert.equal(receipt.status, "0x1");
  assert.equal(receipt.logs.length, 1);
  assert.equal(receipt.logs[0].address, contract);
  assert.deepEqual(receipt.logs[0].topics, [topic]);
  assert.notEqual(receipt.logsBloom, `0x${"0".repeat(512)}`);

  const logsResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "eth_getLogs",
      params: [{ address: contract, topics: [topic] }],
    }),
  });
  assert.deepEqual((await logsResponse.json()).result, receipt.logs);
});

test("failed DOS transactions revert storage and logs but retain nonce and gas charge", async (t) => {
  const state = new StateManager();
  const sender = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
  const contract = "0x6666666666666666666666666666666666666666";
  const storageKey = `0x${"0".repeat(63)}1`;
  const setup = state.beginTransaction();
  setup.setBalance(sender, 1_000_000_000_000_000_000n);
  setup.setCode(
    contract,
    Uint8Array.from(Buffer.from("b404be0002ba2002cd60cd21", "hex")),
  );
  setup.commit();
  const baseSnapshot = new Uint8Array(1_048_576);
  baseSnapshot.set(Buffer.from(storageKey.slice(2), "hex"), 0x10200);
  baseSnapshot.set(Buffer.from(`0x${"0".repeat(63)}7`.slice(2), "hex"), 0x10220);

  const { server, url } = await startTestServer({ state, chainId: 97n, baseSnapshot });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const raw = "0x02f86b6180843b9aca008477359400830186a09466666666666666666666666666666666666666668080c001a0514c61e0171d5dc800252f9e4dd171e0b5f470c294277d3ae1f26db5bf54ca6aa04383c06e356a13e27c8155fc34171330cf5d7a1d25ee35f23e5da726be9366d3";

  const sentResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_sendRawTransaction",
      params: [raw],
    }),
  });
  const sent = await sentResponse.json();
  const receiptResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "eth_getTransactionReceipt",
      params: [sent.result],
    }),
  });
  const receipt = (await receiptResponse.json()).result;
  assert.equal(receipt.status, "0x0");
  assert.equal(receipt.logs.length, 0);
  assert.ok(BigInt(receipt.gasUsed) > 21_000n);
  assert.equal(state.getNonce(sender), 1n);
  assert.equal(state.getStorage(contract, storageKey), `0x${"0".repeat(64)}`);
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

test("Engine API requires a valid JWT and stores payload/forkchoice state", async (t) => {
  const secret = "bcos-engine-test-secret";
  const { server, url } = await startTestServer({ engineJwtSecret: secret });
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));

  const unauthorized = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "engine_exchangeCapabilities",
      params: [],
    }),
  });
  assert.equal((await unauthorized.json()).error.code, -32001);

  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 300,
  })).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signature = createHmac("sha256", secret).update(signingInput).digest().toString("base64url");
  const authorization = `Bearer ${signingInput}.${signature}`;

  const exchange = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "engine_exchangeCapabilities",
      params: [],
    }),
  });
  assert.ok((await exchange.json()).result.methods.includes("engine_newPayloadV3"));

  const blockHash = `0x${"a".repeat(64)}`;
  const payloadResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "engine_newPayloadV3",
      params: [{
        blockHash,
        parentHash: `0x${"0".repeat(64)}`,
        blockNumber: "0x0",
        transactions: [],
      }],
    }),
  });
  assert.equal((await payloadResponse.json()).result.status, "VALID");

  const payloadId = `0x${blockHash.slice(2, 18).padEnd(16, "0")}`;
  const getPayload = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 5,
      method: "engine_getPayloadV3",
      params: [payloadId],
    }),
  });
  assert.equal((await getPayload.json()).result.payloadId, payloadId);

  const forkchoiceResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 4,
      method: "engine_forkchoiceUpdatedV3",
      params: [{ headBlockHash: blockHash, safeBlockHash: blockHash, finalizedBlockHash: blockHash }],
    }),
  });
  assert.equal((await forkchoiceResponse.json()).result.payloadStatus.status, "VALID");

  const unknownSafeResponse = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 6,
      method: "engine_forkchoiceUpdatedV3",
      params: [{
        headBlockHash: blockHash,
        safeBlockHash: `0x${"c".repeat(64)}`,
        finalizedBlockHash: blockHash,
      }],
    }),
  });
  assert.equal((await unknownSafeResponse.json()).result.payloadStatus.status, "INVALID");
});

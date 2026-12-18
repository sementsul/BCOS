import assert from "node:assert/strict";
import { test } from "node:test";

import {
  decodeSignedTransaction,
  encodeRlp,
  keccak256,
  TransactionDecodeError,
} from "../dist/core.js";

function numberBytes(value) {
  if (value === 0n) return new Uint8Array();
  const bytes = [];
  for (let current = value; current > 0n; current >>= 8n) {
    bytes.unshift(Number(current & 0xffn));
  }
  return Uint8Array.from(bytes);
}

function hexBytes(value) {
  return Uint8Array.from(Buffer.from(value.replace(/^0x/, ""), "hex"));
}

function signWithPrivateKeyOne(signingHash) {
  const n = 0xffff_ffff_ffff_ffff_ffff_ffff_ffff_fffebaaedce6af48a03bbfd25e8cd0364141n;
  const r = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
  const z = BigInt(`0x${Buffer.from(signingHash).toString("hex")}`);
  const privateKey = 1n;
  let s = ((z + r * privateKey) % n);
  let parity = 0;
  if (s > (n >> 1n)) {
    s = n - s;
    parity = 1;
  }
  return { r, s, parity };
}

function signLegacy(chainId, fields) {
  const signingPayload = encodeRlp([
    ...fields,
    numberBytes(chainId),
    new Uint8Array(),
    new Uint8Array(),
  ]);
  const hash = keccak256(signingPayload);
  const signature = signWithPrivateKeyOne(hash);
  return encodeRlp([
    ...fields,
    numberBytes(chainId * 2n + 35n + BigInt(signature.parity)),
    bigintBytes(signature.r),
    bigintBytes(signature.s),
  ]);
}

function signEip1559(fields) {
  const { parity, r, s } = signWithPrivateKeyOne(
    keccak256(Uint8Array.from([0x02, ...encodeRlp(fields)])),
  );
  return Uint8Array.from([
    0x02,
    ...encodeRlp([
      ...fields,
      numberBytes(BigInt(parity)),
      bigintBytes(r),
      bigintBytes(s),
    ]),
  ]);
}

function bigintBytes(value) {
  return numberBytes(value);
}

test("rejects malformed, unprotected, and wrong-chain legacy transactions", () => {
  assert.throws(() => decodeSignedTransaction(new Uint8Array(), 97n), TransactionDecodeError);
  const unprotected = encodeRlp([
    new Uint8Array(), new Uint8Array([1]), new Uint8Array([0x52, 0x08]),
    new Uint8Array(20), new Uint8Array(), new Uint8Array(), new Uint8Array([27]),
    new Uint8Array([1]), new Uint8Array([1]),
  ]);
  assert.throws(
    () => decodeSignedTransaction(unprotected, 97n),
    /Unprotected legacy/,
  );
  assert.throws(
    () => decodeSignedTransaction(new Uint8Array([0x02, 0xc0]), 97n),
    /exactly 12 RLP fields/,
  );
});

test("decodes a chain-protected legacy transaction and recovers its sender", () => {
  const chainId = 97n;
  const recipient = Buffer.from("1111111111111111111111111111111111111111", "hex");
  const fields = [
    numberBytes(0n),
    numberBytes(2_000_000_000n),
    numberBytes(21_000n),
    recipient,
    numberBytes(123n),
    new Uint8Array(),
  ];
  const decoded = decodeSignedTransaction(signLegacy(chainId, fields), chainId);

  assert.equal(decoded.type, "legacy");
  assert.equal(decoded.sender, "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
  assert.equal(decoded.chainId, chainId);
  assert.equal(decoded.nonce, 0n);
  assert.equal(decoded.gasPrice, 2_000_000_000n);
  assert.equal(decoded.gasLimit, 21_000n);
  assert.equal(decoded.to, `0x${recipient.toString("hex")}`);
  assert.equal(decoded.value, 123n);
  assert.equal(decoded.hash.length, 66);
});

test("decodes EIP-1559 transactions and rejects invalid fee caps or chain IDs", () => {
  const chainId = 97n;
  const recipient = Buffer.from("2222222222222222222222222222222222222222", "hex");
  const fields = [
    numberBytes(chainId),
    numberBytes(4n),
    numberBytes(3n),
    numberBytes(8n),
    numberBytes(50_000n),
    recipient,
    numberBytes(5n),
    Buffer.from("aabb", "hex"),
    [],
  ];
  const decoded = decodeSignedTransaction(signEip1559(fields), chainId);

  assert.equal(decoded.type, "eip1559");
  assert.equal(decoded.sender, "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
  assert.equal(decoded.maxPriorityFeePerGas, 3n);
  assert.equal(decoded.maxFeePerGas, 8n);
  assert.deepEqual(decoded.data, Uint8Array.from([0xaa, 0xbb]));
  assert.deepEqual(decoded.accessList, []);

  const wrongChain = [...fields];
  wrongChain[0] = numberBytes(56n);
  assert.throws(
    () => decodeSignedTransaction(signEip1559(wrongChain), chainId),
    /chain ID mismatch/,
  );

  const invalidFees = [...fields];
  invalidFees[2] = numberBytes(9n);
  assert.throws(
    () => decodeSignedTransaction(signEip1559(invalidFees), chainId),
    /priority fee cannot exceed max fee/,
  );
});

test("matches independent ethers fixtures for hashes, signing hashes, and recovered senders", () => {
  const fixtures = [
    {
      raw: "0xf8648084773594008252089411111111111111111111111111111111111111117b8081e6a0f31aa0defcbf9b0cc7cfc94c3e2004851563d3dee43ba99e76bc6716f1506ffda00e5d7fffb651da695d383767d8656de08765525175ce0a839e948904b749e39c",
      hash: "0x19da34960e8508584f73727465b674d95c025fe0214df3e19623e0265431aee2",
      signingHash: "751c96f7428eafe113223078542cc60b39d14db3c40789e4c92453ce9fc204a5",
    },
    {
      raw: "0x02f8646104030882c3509422222222222222222222222222222222222222220582aabbc080a0af4be8ad7449e24b7781a5fdd029af4ace5199ec2c7aceffa4820d84fd39bfa6a0740d18417162d3881eb9065020efa68d7f0bdb30241fa7027f4f4668c4b1da8a",
      hash: "0xc9413e73177f805cf6eddfbe3f108004034ae1a21968436463882cb5a32af312",
      signingHash: "ff05b85b6a5b50e70f63e65c94616499d600d9cc9095a663f6d91daf7d0da34c",
    },
  ];

  for (const fixture of fixtures) {
    const decoded = decodeSignedTransaction(hexBytes(fixture.raw), 97n);
    assert.equal(decoded.sender, "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf");
    assert.equal(decoded.hash, fixture.hash);
    assert.equal(Buffer.from(decoded.signingHash).toString("hex"), fixture.signingHash);
  }
});

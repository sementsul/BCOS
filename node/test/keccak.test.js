import assert from "node:assert/strict";
import { test } from "node:test";

import { functionSelector, keccak256Hex } from "../dist/core.js";

test("Keccak-256 matches Ethereum's empty-input vector", () => {
  assert.equal(
    keccak256Hex(new Uint8Array()),
    "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
  );
});

test("function selectors match common ERC-20 methods", () => {
  assert.equal(functionSelector("transfer(address,uint256)"), "0xa9059cbb");
  assert.equal(functionSelector("approve(address,uint256)"), "0x095ea7b3");
  assert.throws(() => functionSelector("transfer (address,uint256)"), TypeError);
});

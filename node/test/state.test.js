import assert from "node:assert/strict";
import { test } from "node:test";

import {
  StateConflictError,
  StateManager,
  ZERO_STORAGE_WORD,
} from "../dist/core.js";

const ACCOUNT_A = "0x1111111111111111111111111111111111111111";
const ACCOUNT_A_CHECKSUM = "0x1111111111111111111111111111111111111111";
const ACCOUNT_B = "0x2222222222222222222222222222222222222222";
const SLOT = `0x${"a".repeat(64)}`;
const VALUE = `0x${"b".repeat(64)}`;

test("state commits balances, nonces, code, and storage atomically", () => {
  const state = new StateManager();
  const transaction = state.beginTransaction();
  transaction.setBalance(ACCOUNT_A, 25n);
  transaction.setNonce(ACCOUNT_A, 2n);
  transaction.setCode(ACCOUNT_A, Uint8Array.from([0x90, 0xf4]));
  transaction.setStorage(ACCOUNT_A, SLOT, VALUE);

  assert.equal(state.getBalance(ACCOUNT_A), 0n);
  assert.equal(state.revision, 0);

  transaction.commit();

  assert.equal(state.getBalance(ACCOUNT_A), 25n);
  assert.equal(state.getNonce(ACCOUNT_A), 2n);
  assert.deepEqual(state.getCode(ACCOUNT_A), Uint8Array.from([0x90, 0xf4]));
  assert.equal(state.getStorage(ACCOUNT_A, SLOT.toUpperCase().replace("0X", "0x")), VALUE);
  assert.equal(state.revision, 1);
});

test("rollback discards changes and snapshots do not expose mutable state", () => {
  const state = new StateManager();
  const transaction = state.beginTransaction();
  transaction.setBalance(ACCOUNT_A, 10n);
  transaction.setCode(ACCOUNT_A, Uint8Array.from([0x90]));
  transaction.rollback();

  assert.equal(state.getBalance(ACCOUNT_A), 0n);
  assert.deepEqual(state.getCode(ACCOUNT_A), new Uint8Array());

  const committed = state.beginTransaction();
  const externalCode = Uint8Array.from([0xf4]);
  committed.setCode(ACCOUNT_A, externalCode);
  committed.commit();
  externalCode[0] = 0;
  const snapshot = state.getAccount(ACCOUNT_A);
  snapshot.code[0] = 0;
  assert.equal(state.getCode(ACCOUNT_A)[0], 0xf4);
});

test("state root is deterministic and changes with balances", () => {
  const state = new StateManager();
  const transaction = state.beginTransaction();
  transaction.setBalance(ACCOUNT_A, 100n);
  transaction.commit();
  const root = state.getStateRoot();
  assert.equal(root, state.getStateRoot());

  const other = state.beginTransaction();
  other.setBalance(ACCOUNT_A, 101n);
  other.commit();
  assert.notEqual(state.getStateRoot(), root);
});

test("failed transfers do not partially change the transaction", () => {
  const state = new StateManager();
  const setup = state.beginTransaction();
  setup.setBalance(ACCOUNT_A, 1n);
  setup.commit();

  const transfer = state.beginTransaction();
  assert.throws(() => transfer.transfer(ACCOUNT_A, ACCOUNT_B, 2n), /Insufficient balance/);
  assert.equal(transfer.getBalance(ACCOUNT_A), 1n);
  assert.equal(transfer.getBalance(ACCOUNT_B), 0n);
  transfer.commit();

  assert.equal(state.getBalance(ACCOUNT_A), 1n);
  assert.equal(state.getBalance(ACCOUNT_B), 0n);
});

test("nested state transactions merge only on success and remain rollbackable", () => {
  const state = new StateManager();
  const parent = state.beginTransaction();
  parent.setStorage(ACCOUNT_A, SLOT, VALUE);

  const reverted = parent.beginNestedTransaction();
  reverted.setStorage(ACCOUNT_A, SLOT, ZERO_STORAGE_WORD);
  reverted.setBalance(ACCOUNT_B, 4n);
  reverted.rollback();
  assert.equal(parent.getStorage(ACCOUNT_A, SLOT), VALUE);
  assert.equal(parent.getBalance(ACCOUNT_B), 0n);

  const successful = parent.beginNestedTransaction();
  successful.setStorage(ACCOUNT_A, SLOT, ZERO_STORAGE_WORD);
  successful.setBalance(ACCOUNT_B, 5n);
  successful.commit();
  assert.equal(parent.getStorage(ACCOUNT_A, SLOT), ZERO_STORAGE_WORD);
  assert.equal(parent.getBalance(ACCOUNT_B), 5n);

  parent.rollback();
  assert.equal(state.getStorage(ACCOUNT_A, SLOT), ZERO_STORAGE_WORD);
  assert.equal(state.getBalance(ACCOUNT_B), 0n);
});

test("recipient balance overflow does not partially apply a transfer", () => {
  const state = new StateManager();
  const setup = state.beginTransaction();
  setup.setBalance(ACCOUNT_A, 1n);
  setup.setBalance(ACCOUNT_B, (1n << 256n) - 1n);
  setup.commit();

  const transfer = state.beginTransaction();
  assert.throws(
    () => transfer.transfer(ACCOUNT_A, ACCOUNT_B, 1n),
    /unsigned 256-bit integer/,
  );
  assert.equal(transfer.getBalance(ACCOUNT_A), 1n);
  assert.equal(transfer.getBalance(ACCOUNT_B), (1n << 256n) - 1n);
  transfer.commit();

  assert.equal(state.getBalance(ACCOUNT_A), 1n);
  assert.equal(state.getBalance(ACCOUNT_B), (1n << 256n) - 1n);
});

test("zero storage values delete slots and optimistic conflicts are rejected", () => {
  const state = new StateManager();
  const first = state.beginTransaction();
  const stale = state.beginTransaction();

  first.setBalance(ACCOUNT_A, 7n);
  first.setStorage(ACCOUNT_A, SLOT, VALUE);
  first.commit();
  assert.equal(state.getStorage(ACCOUNT_A, SLOT), VALUE);
  assert.equal(stale.getBalance(ACCOUNT_A), 0n);

  stale.setBalance(ACCOUNT_B, 9n);
  assert.throws(() => stale.commit(), StateConflictError);
  assert.equal(state.getBalance(ACCOUNT_B), 0n);

  const clear = state.beginTransaction();
  clear.setStorage(ACCOUNT_A, SLOT, ZERO_STORAGE_WORD);
  clear.commit();
  assert.equal(state.getStorage(ACCOUNT_A, SLOT), ZERO_STORAGE_WORD);
});

test("state validates addresses, storage words, and U256 numeric fields", () => {
  const state = new StateManager();
  const transaction = state.beginTransaction();

  assert.equal(state.getBalance(ACCOUNT_A_CHECKSUM.toUpperCase().replace("0X", "0x")), 0n);
  assert.throws(() => transaction.setBalance("0x1234", 1n), TypeError);
  assert.throws(() => transaction.setNonce(ACCOUNT_A, -1n), /unsigned 256-bit integer/);
  assert.throws(() => transaction.setBalance(ACCOUNT_A, 1n << 256n), /unsigned 256-bit integer/);
  assert.throws(() => transaction.transfer(ACCOUNT_A, ACCOUNT_B, -1n), /unsigned 256-bit integer/);
  assert.throws(() => transaction.setStorage(ACCOUNT_A, "0x01", VALUE), TypeError);
  assert.throws(() => transaction.setStorage(ACCOUNT_A, SLOT, "0x01"), TypeError);
  transaction.rollback();
});

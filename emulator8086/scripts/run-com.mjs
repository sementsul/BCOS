#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  executeComInTransaction,
  GasMeter,
  MAX_COM_PROGRAM_SIZE,
  StateManager,
} from "../../node/dist/index.js";

function parseHex(value, name, { even = false } = {}) {
  if (value === undefined) return undefined;
  const text = String(value).trim();
  if (!text.startsWith("0x")) throw new Error(`${name} must be O"-prefixed hex.`);
  if (even && (text.length % 2) !== 0) return undefined;
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(text)) throw new Error(`${name} must be hex bytes.`);
  return Uint8Array.from(Buffer.from(text.slice(2), "hex"));
}

function main() {
  const args = process.argv.slice(2);
  const options = { chainId: 32902 };
  let binPath;
  let inputHex;
  let gasLimit = 100_000n;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--bin") binPath = args[++index];
    else if (arg === "--input") inputHex = args[++index];
    else if (arg === "--steps") options.instructionLimit = Number(args[++index]);
    else if (arg === "--gas") gasLimit = BigInt(args[++index]);
    else if (arg === "--chain-id") options.chainId = BigInt(args[++index]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!binPath) throw new Error("--bin is required.");
  const resolvedBinPath = path.resolve(binPath);
  const code = new Uint8Array(fs.readFileSync(resolvedBinPath));
  if (code.length > MAX_COM_PROGRAM_SIZE) throw new Error(`COM code exceeds ${MAX_COM_PROGRAM_SIZE} bytes.`);
  if (inputHex === undefined) {
    const buffer = fs.readFileSync(0);
    if (buffer.length > 0) inputHex = `0x${buffer.toString("hex")}`;
  }
  const calldata = parseHex(inputHex, "input");
  const state = new StateManager();
  const accountsBefore = state.getAllAccounts().map((account) => JSON.stringify(account));
  const transaction = state.beginTransaction();
  const gas = new GasMeter(gasLimit);
  const result = executeComInTransaction(transaction, code, gas, {
    instructionLimit: options.instructionLimit ?? 100000,
    call: {
      calldata,
      contractAddress: "0x1111111111111111111111111111111111111111",
      sender: "0x2222222222222222222222222222222222222222",
      origin: "0x2222222222222222222222222222222222222222",
      value: 0n,
      blockNumber: 1n,
      timestamp: 0n,
      chainId: options.chainId,
    },
  });
  transaction.commit();
  const accountsAfter = state.getAllAccounts();
  const stateDiff = {};
  const serializeAccount = (account) => ({
    address: account.address,
    balance: account.balance.toString(10),
    nonce: account.nonce.toString(10),
    code: `0x${Buffer.from(account.code).toString("hex")}`,
    storage: Object.fromEntries(account.storage.entries()),
  });
  for (const account of accountsAfter) {
    const before = accountsBefore.find((encoded) => JSON.parse(encoded).address === account.address);
    if (before === undefined) stateDiff[account.address] = serializeAccount(account);
  }
  console.log(JSON.stringify({
    status: "ok",
    stepsUsed: result.instructionCount,
    returnDataHex: `0x${Buffer.from(result.returnData ?? new Uint8Array()).toString("hex")}`,
    stateDiff,
    error: null,
  }));
}

try {
  main();
} catch (error) {
  console.log(JSON.stringify({
    status: "error",
    stepsUsed: 0,
    returnDataHex: "0x",
    stateDiff: {},
    error: error instanceof Error ? error.message : String(error),
  }));
  process.exitCode = 1;
}

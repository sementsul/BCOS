#!/usr/bin/env node

import { createLocalRpcServer } from "./local-rpc.js";

const host = process.env.BCOS_RPC_HOST ?? "127.0.0.1";
const portText = process.env.BCOS_RPC_PORT ?? "8545";
const port = Number(portText);
const chainId = parseChainId(process.env.BCOS_CHAIN_ID ?? "32902");
const allocations = parseAllocations(process.env.BCOS_GENESIS_ALLOCATIONS);
const usdtAddress = process.env.BCOS_DEX_USDT_ADDRESS;
const poolAddress = process.env.BCOS_DEX_POOL_ADDRESS;
const dex =
  usdtAddress !== undefined && poolAddress !== undefined
    ? { usdtAddress, poolAddress }
    : undefined;
const engineJwtSecret = process.env.BCOS_ENGINE_JWT_SECRET;
if (engineJwtSecret === undefined || engineJwtSecret.length < 32) {
  throw new Error("BCOS_ENGINE_JWT_SECRET must be set to at least 32 characters.");
}

if (
  host !== "127.0.0.1" &&
  host !== "::1" &&
  process.env.BCOS_RPC_ALLOW_NON_LOOPBACK !== "true"
) {
  throw new Error("The prototype RPC can only bind to the loopback interface.");
}
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("BCOS_RPC_PORT must be an integer from 1 to 65535.");
}

const server = createLocalRpcServer({ chainId, allocations, engineJwtSecret, dex });
server.on("error", (error: Error) => {
  console.error("Failed to start local RPC server.", error);
  process.exitCode = 1;
});
server.listen(port, host, () => {
  console.log(`Experimental BCOS emulator RPC listening on http://${host}:${port}/`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close((error?: Error) => {
      if (error !== undefined) {
        console.error("Failed to close local RPC server cleanly.", error);
        process.exitCode = 1;
      }
    });
  });
}

function parseChainId(value: string): bigint {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) {
    throw new Error("BCOS_CHAIN_ID must be a positive decimal integer.");
  }
  const chainId = BigInt(value);
  if (chainId === 0n) throw new Error("BCOS_CHAIN_ID must be greater than zero.");
  return chainId;
}

function parseAllocations(value: string | undefined): Record<string, bigint> | undefined {
  if (value === undefined || value.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("BCOS_GENESIS_ALLOCATIONS must be a JSON object of addresses and wei balances.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("BCOS_GENESIS_ALLOCATIONS must be a JSON object of addresses and wei balances.");
  }

  const allocations: Record<string, bigint> = Object.create(null) as Record<string, bigint>;
  for (const [address, balance] of Object.entries(parsed)) {
    if (
      typeof balance !== "string" ||
      !/^(?:0|[1-9][0-9]*|0x(?:0|[1-9a-fA-F][0-9a-fA-F]*))$/.test(balance)
    ) {
      throw new Error(`Genesis balance for ${address} must be a canonical decimal or hex integer string.`);
    }
    allocations[address] = BigInt(balance);
  }
  return allocations;
}

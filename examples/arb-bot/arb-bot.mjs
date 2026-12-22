#!/usr/bin/env node
/**
 * Reference arbitrage bot for BCOS (logical chain ID 8086).
 *
 * It reads the pool reserves through the BCOS RPC, prices the same trade on an
 * external venue, and reports whether a signed transaction is worth submitting.
 * It never handles a private key: signing stays in the caller's wallet.
 *
 * Usage:
 *   node examples/arb-bot/arb-bot.mjs \
 *     --rpc http://127.0.0.1:8545 \
 *     --pool 0x<pool address> \
 *     --token-a 0x<base token> \
 *     --token-b 0x<quote token> \
 *     --amount 1000000000000000000 \
 *     --external-out 2000000000000000000
 */

const RESERVE0_SLOT = process.env.BCOS_RESERVE0_SLOT ?? "";
const RESERVE1_SLOT = process.env.BCOS_RESERVE1_SLOT ?? "";
const GET_RESERVES_SELECTOR = "0x0902f1ac";
const AMM_FEE_NUMERATOR = 997n;
const AMM_FEE_DENOMINATOR = 1000n;

function parseArgs(argv) {
  const options = {
    rpc: "http://127.0.0.1:8545",
    amount: 0n,
    externalOut: 0n,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--rpc") options.rpc = argv[++index];
    else if (arg === "--pool") options.pool = argv[++index];
    else if (arg === "--token-a") options.tokenA = argv[++index];
    else if (arg === "--token-b") options.tokenB = argv[++index];
    else if (arg === "--amount") options.amount = BigInt(argv[++index]);
    else if (arg === "--external-out") options.externalOut = BigInt(argv[++index]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!options.pool || !options.tokenA || !options.tokenB) {
    throw new Error("--pool, --token-a and --token-b are required.");
  }
  if (options.amount <= 0n) throw new Error("--amount must be positive.");
  return options;
}

async function rpc(url, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const payload = await response.json();
  if (payload.error !== undefined) {
    throw new Error(`${method} failed: ${payload.error.message}`);
  }
  return payload.result;
}

async function readStorage(rpcUrl, address, slot) {
  const value = await rpc(rpcUrl, "eth_getStorageAt", [address, slot, "latest"]);
  return BigInt(value);
}

function storageWordSlot(index) {
  return `0x${"0".repeat(63)}${index.toString(16)}`;
}

/** Uniswap-V2 constant-product output with a 0.3% fee. */
function getAmountOut(amountIn, reserveIn, reserveOut) {
  const amountInWithFee = amountIn * AMM_FEE_NUMERATOR;
  const numerator = amountInWithFee * reserveOut;
  const denominator = reserveIn * AMM_FEE_DENOMINATOR + amountInWithFee;
  return numerator / denominator;
}

/**
 * Reads the reserves of a pool. The call getReserves() is the one every
 * Uniswap shaped pool answers, and the contract of the pool of chain 8086
 * answers it as well. When the pool does not answer the call, the two
 * storage slots are read instead.
 */
async function readReserves(rpcUrl, pool, reserve0Slot, reserve1Slot) {
  try {
    const answer = await rpc(rpcUrl, "eth_call", [
      { to: pool, data: GET_RESERVES_SELECTOR },
      "latest",
    ]);
    if (typeof answer === "string" && answer.length === 2 + 128) {
      const reserve0 = BigInt(`0x${answer.slice(2, 66)}`);
      const reserve1 = BigInt(`0x${answer.slice(66, 130)}`);
      return [reserve0, reserve1];
    }
  } catch {
    // The pool does not answer the call; the slots are read below.
  }
  return Promise.all([
    readStorage(rpcUrl, pool, reserve0Slot),
    readStorage(rpcUrl, pool, reserve1Slot),
  ]);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  // The environment variables override the default low slots, so the example
  // runs against any pool that mirrors the reference reserve layout.
  const reserve0Slot = RESERVE0_SLOT || storageWordSlot(1);
  const reserve1Slot = RESERVE1_SLOT || storageWordSlot(2);

  const chainId = await rpc(options.rpc, "eth_chainId", []);
  if (BigInt(chainId) !== 8086n) {
    throw new Error(`Unexpected BCOS chain ID: ${chainId}. Expected 0x1f96.`);
  }

  const [reserveA, reserveB] = await readReserves(
    options.rpc,
    options.pool,
    reserve0Slot,
    reserve1Slot,
  );
  const localOut = getAmountOut(options.amount, reserveA, reserveB);
  const profit = localOut - options.externalOut;

  const report = {
    chainId,
    pool: options.pool,
    reserves: { tokenA: reserveA.toString(), tokenB: reserveB.toString() },
    amountIn: options.amount.toString(),
    localAmountOut: localOut.toString(),
    externalAmountOut: options.externalOut.toString(),
    profit: profit.toString(),
    profitable: profit > 0n,
    note: "Gas, BSC carrier cost and relayer fees are not included in this estimate.",
  };
  console.log(JSON.stringify(report, null, 2));
  if (!report.profitable) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});

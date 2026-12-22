#!/usr/bin/env node
/**
 * Reference arbitrage bot for BCOS (logical chain ID 32902).
 *
 * It reads the pool reserves through the BCOS RPC, prices both directions of
 * the trade against an external quote, and reports whether the pair is out
 * of line. It never handles a private key: signing stays in the caller's
 * wallet.
 *
 * Usage:
 *   node examples/arb-bot/arb-bot.mjs \
 *     --rpc https://8086.sementsulms.workers.dev \
 *     --pool 0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295 \
 *     --amount 10000000000000000 \
 *     --external-bnb-price 440700000000000000000 \
 *     --markets
 *
 * `--markets` prints both directions:
 *
 *   bnbForUsdt  the native asset goes in, the token comes out
 *               (POOL.COM swapExactBnbForUsdt)
 *   usdtForBnb  the token goes in, the native asset comes out
 *               (ROUTER.COM swapExactUsdtForBnb)
 *
 * With `--markets` the bot needs the external price of one BNB in USDT; the
 * comparison is a constant-product quote against that price, with the 0.3%
 * fee of the pool. Gas, the BSC carrier cost and the relayer cost are not
 * included: a bot must price them before it treats a positive number as a
 * profit.
 *
 * The swap is submitted the normal way of a wallet: a signed envelope of
 * chain 32902 goes to eth_sendRawTransaction of the worker, the relayer
 * publishes it through DosInbox on BSC, and after the carrier is finalized
 * the indexer derives the logical block. The example does not sign; it
 * prints the calldata of the swap to sign.
 */

const RESERVE0_SLOT = process.env.BCOS_RESERVE0_SLOT ?? "";
const RESERVE1_SLOT = process.env.BCOS_RESERVE1_SLOT ?? "";
const GET_RESERVES_SELECTOR = "0x0902f1ac";
const SWAP_BNB_FOR_USDT_SELECTOR = "0xad5cc23d"; // swapExactBnbForUsdt(uint256)
const SWAP_USDT_FOR_BNB_SELECTOR = "0x56cb55da"; // swapExactUsdtForBnb(uint256)
const POOL = "0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295";
const ROUTER = "0x9CbeAc5c9ABABE037CCaa0e6Be8E532A88297384";
const AMM_FEE_NUMERATOR = 997n;
const AMM_FEE_DENOMINATOR = 1000n;

function parseArgs(argv) {
  const options = {
    rpc: "http://127.0.0.1:8545",
    amount: 0n,
    externalOut: 0n,
    externalBnbPrice: null,
    markets: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--rpc") options.rpc = argv[++index];
    else if (arg === "--pool") options.pool = argv[++index];
    else if (arg === "--token-a") options.tokenA = argv[++index];
    else if (arg === "--token-b") options.tokenB = argv[++index];
    else if (arg === "--amount") options.amount = BigInt(argv[++index]);
    else if (arg === "--external-out") options.externalOut = BigInt(argv[++index]);
    else if (arg === "--external-bnb-price") options.externalBnbPrice = BigInt(argv[++index]);
    else if (arg === "--markets") options.markets = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.markets) {
    if (options.amount <= 0n) throw new Error("--amount must be positive.");
    if (options.externalBnbPrice === null || options.externalBnbPrice <= 0n) {
      throw new Error("--markets needs --external-bnb-price (the price of 1 BNB in USDT, wei).");
    }
    options.pool ??= POOL;
    return options;
  }
  if (!options.pool || !options.tokenA || !options.tokenB) {
    throw new Error("--pool, --token-a and --token-b are required (or use --markets).");
  }
  if (options.amount <= 0n) throw new Error("--amount must be positive.");
  if (options.externalOut === 0n && options.amount > 0n) {
    throw new Error("--external-out is required: the quote of the external venue.");
  }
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
 * Uniswap shaped pool answers, and the contract of the pool of chain 32902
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

function calldata(selector, amount) {
  return selector + amount.toString(16).padStart(64, "0");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const reserve0Slot = RESERVE0_SLOT || storageWordSlot(1);
  const reserve1Slot = RESERVE1_SLOT || storageWordSlot(2);

  const chainId = await rpc(options.rpc, "eth_chainId", []);
  if (BigInt(chainId) !== 32902n) {
    throw new Error(`Unexpected BCOS chain ID: ${chainId}. Expected 0x8086.`);
  }

  const [reserveA, reserveB] = await readReserves(
    options.rpc,
    options.pool,
    reserve0Slot,
    reserve1Slot,
  );

  if (options.markets) {
    // reserve0 is the native asset, reserve1 is the token. The external
    // price is the USDT value of one BNB, so selling one BNB on the open
    // market yields the price, and selling `amount` of the token yields
    // amount * price / 1e18 of BNB.
    const [bnbReserve, usdtReserve] = [reserveA, reserveB];
    const amountIn = options.amount;
    const externalBnbPrice = options.externalBnbPrice;
    const externalUsdtForBnb = (externalBnbPrice * amountIn) / 10n ** 18n;
    const externalBnbForUsdt = (amountIn * 10n ** 18n) / externalBnbPrice;

    const bnbForUsdtOut = getAmountOut(amountIn, bnbReserve, usdtReserve);
    const usdtForBnbOut = getAmountOut(amountIn, usdtReserve, bnbReserve);

    const report = {
      chainId,
      pool: options.pool,
      reserves: { bnb: bnbReserve.toString(), usdt: usdtReserve.toString() },
      amountIn: amountIn.toString(),
      externalBnbPriceUsdt: externalBnbPrice.toString(),
      directions: {
        bnbForUsdt: {
          venue: POOL,
          selector: SWAP_BNB_FOR_USDT_SELECTOR,
          localAmountOut: bnbForUsdtOut.toString(),
          externalAmountOut: externalUsdtForBnb.toString(),
          profit: (bnbForUsdtOut - externalUsdtForBnb).toString(),
          profitable: bnbForUsdtOut > externalUsdtForBnb,
        },
        usdtForBnb: {
          venue: ROUTER,
          selector: SWAP_USDT_FOR_BNB_SELECTOR,
          localAmountOut: usdtForBnbOut.toString(),
          externalAmountOut: externalBnbForUsdt.toString(),
          profit: (usdtForBnbOut - externalBnbForUsdt).toString(),
          profitable: usdtForBnbOut > externalBnbForUsdt,
        },
      },
      note:
        "Gas, BSC carrier cost and relayer fees are not included. " +
        "A direction is a candidate; price the costs before trading.",
    };
    report.trades = {
      bnbForUsdt: {
        to: POOL,
        data: calldata(SWAP_BNB_FOR_USDT_SELECTOR, amountIn),
      },
      usdtForBnb: {
        to: ROUTER,
        data: calldata(SWAP_USDT_FOR_BNB_SELECTOR, amountIn),
      },
    };
    console.log(JSON.stringify(report, null, 2));
    return;
  }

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

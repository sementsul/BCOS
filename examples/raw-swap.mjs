#!/usr/bin/env node
// Twenty lines a bot needs to price a swap on chain 32902.
//
//   node examples/raw-swap.mjs [--from 0x<your address>]
//
// It reads the reserves through eth_call, prices a swap of 0.01 BNB in both
// directions with the 0.3% fee of the pair, and, when an address is given,
// estimates the gas of each swap with that address as the sender (the chain
// checks the balance and the nonce of the sender, so an estimate without a
// funded sender is refused). It signs nothing and sends nothing: the wallet
// signs the envelope, and the worker queues it for the relayer.
const RPC = process.env.BCOS_RPC_URL ?? "https://8086.sementsulms.workers.dev";
const POOL = "0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295";
const ROUTER = "0x9CbeAc5c9ABABE037CCaa0e6Be8E532A88297384";
const AMOUNT = 10_000_000_000_000_000n; // 0.01 BNB

const fromIndex = process.argv.indexOf("--from");
const from = fromIndex >= 0 ? process.argv[fromIndex + 1] : undefined;

async function rpc(method, params) {
  const response = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const payload = await response.json();
  if (payload.error !== undefined) throw new Error(`${method}: ${payload.error.message}`);
  return payload.result;
}

const reserves = await rpc("eth_call", [{ to: POOL, data: "0x0902f1ac" }, "latest"]);
const bnb = BigInt(`0x${reserves.slice(2, 66)}`);
const usdt = BigInt(`0x${reserves.slice(66, 130)}`);
const out = (amount, rIn, rOut) => (amount * 997n * rOut) / (rIn * 1000n + amount * 997n);
const callData = (selector, amount) => selector + amount.toString(16).padStart(64, "0");
const bnbForUsdt = "0xad5cc23d";
const usdtForBnb = "0x56cb55da";

const estimate = async (to, data) => {
  if (from === undefined) return null;
  try {
    return await rpc("eth_estimateGas", [{ from, to, data }, "latest"]);
  } catch (error) {
    return { error: error.message };
  }
};

console.log(JSON.stringify({
  chainId: await rpc("eth_chainId", []),
  from: from ?? null,
  reserves: { bnb: bnb.toString(), usdt: usdt.toString() },
  amountIn: AMOUNT.toString(),
  bnbForUsdt: {
    to: POOL,
    data: callData(bnbForUsdt, AMOUNT),
    quotedOut: out(AMOUNT, bnb, usdt).toString(),
    gas: await estimate(POOL, callData(bnbForUsdt, AMOUNT)),
  },
  usdtForBnb: {
    to: ROUTER,
    data: callData(usdtForBnb, AMOUNT),
    quotedOut: out(AMOUNT, usdt, bnb).toString(),
    gas: await estimate(ROUTER, callData(usdtForBnb, AMOUNT)),
  },
}, null, 2));

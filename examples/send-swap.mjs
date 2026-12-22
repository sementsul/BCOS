#!/usr/bin/env node
// A bot signs a swap of chain 32902 and submits it through the public RPC.
//
//   DEPLOYER_PRIVATE_KEY=0x... node examples/send-swap.mjs \
//     --direction usdtForBnb --amount 1000000000000000
//
// The direction is one of:
//   bnbForUsdt  -> POOL.COM.swapExactBnbForUsdt(uint256)  0xad5cc23d
//   usdtForBnb  -> ROUTER.COM.swapExactUsdtForBnb(uint256) 0x56cb55da
//
// The flow is the flow of a wallet: sign locally, submit with
// eth_sendRawTransaction, wait until the relayer publishes the envelope on
// BSC and the indexer derives the logical block, read the receipt. The key
// never leaves this process and never reaches the RPC endpoint.
// The example runs from the repository without its own package.json, so the
// dependency is taken from the chain workspace, which already pins ethers.
import { ethers } from "../chain/node_modules/ethers/lib.esm/index.js";

const RPC = process.env.BCOS_RPC_URL ?? "https://8086.sementsulms.workers.dev";
const CHAIN_ID = 32902n;
const POOL = "0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295";
const ROUTER = "0x9CbeAc5c9ABABE037CCaa0e6Be8E532A88297384";
const DIRECTION = {
  bnbForUsdt: { to: POOL, selector: "0xad5cc23d" },
  usdtForBnb: { to: ROUTER, selector: "0x56cb55da" },
};

const args = process.argv.slice(2);
let direction = "bnbForUsdt";
let amount = 10_000_000_000_000_000n;
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--direction") direction = args[++index];
  else if (args[index] === "--amount") amount = BigInt(args[++index]);
  else throw new Error(`Unknown option: ${args[index]}`);
}
const target = DIRECTION[direction];
if (target === undefined) throw new Error("--direction must be bnbForUsdt or usdtForBnb.");
if (amount <= 0n) throw new Error("--amount must be positive.");
if (!process.env.DEPLOYER_PRIVATE_KEY) throw new Error("Set DEPLOYER_PRIVATE_KEY to the wallet of the bot.");

const wallet = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY);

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

const chainId = BigInt(await rpc("eth_chainId", []));
if (chainId !== CHAIN_ID) throw new Error(`Unexpected chain ID ${chainId}.`);
const nonce = BigInt(await rpc("eth_getTransactionCount", [wallet.address, "latest"]));
const maxFeePerGas = BigInt(await rpc("eth_gasPrice", []));
const maxPriorityFeePerGas = BigInt(await rpc("eth_maxPriorityFeePerGas", []));
const data = target.selector + amount.toString(16).padStart(64, "0");
// The swap does not carry value: the accounting takes the token or the native
// asset from the sender's balance, so a plain signed envelope is enough.
const raw = await wallet.signTransaction({
  type: 2,
  chainId: CHAIN_ID,
  nonce,
  to: target.to,
  value: 0n,
  gasLimit: 200_000n,
  maxFeePerGas,
  maxPriorityFeePerGas,
  data,
});
const hash = await rpc("eth_sendRawTransaction", [raw]);
console.log(JSON.stringify({ direction, to: target.to, amount: amount.toString(), nonce: nonce.toString(), hash }, null, 2));

const deadline = Date.now() + Number(process.env.BCOS_WAIT_SECONDS ?? "300") * 1000;
for (;;) {
  const receipt = await rpc("eth_getTransactionReceipt", [hash]);
  if (receipt !== null) {
    console.log(JSON.stringify(receipt, null, 2));
    break;
  }
  if (Date.now() > deadline) {
    throw new Error(`The transaction ${hash} is still in the queue: run chain/scripts/relay-raw-transactions.mjs.`);
  }
  await new Promise((resolve) => setTimeout(resolve, 5_000));
}

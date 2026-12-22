// The cost of the pool of chain 32902, measured against the public endpoint.
//
//   node chain/scripts/dex-benchmark.mjs [--rpc <url>]
//
// It reports the size of the two programs, the gas of the reads and of a
// swap, and what a swap costs in BNB at the price of the settlement chain.
import fs from "node:fs";
import { ethers } from "ethers";

const args = process.argv.slice(2);
let rpcUrl = "https://8086.sementsulms.workers.dev";
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--rpc") rpcUrl = args[++index];
}

const REPO = new URL("../../", import.meta.url);
const POOL = process.env.DEX_POOL_ADDRESS ?? "0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295";
const ROUTER = process.env.DEX_ROUTER_ADDRESS ?? "0x9CbeAc5c9ABABE037CCaa0e6Be8E532A88297384";
const USDT = process.env.DEX_USDT_ADDRESS ?? "0x2d18185df25D7C429127e8Fa45169298aAD09DD2";
const OWNER = process.env.DEX_PROVIDER ?? "0xa9f552C0Ba2a0E766E7A979E0039e84F7f1c85cd";
const SWAP_AMOUNT = 10_000_000_000_000_000n;

async function rpc(method, params) {
  const response = await fetch(rpcUrl, {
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

const selector = (signature) => ethers.id(signature).slice(0, 10);
const usdtCode = fs.readFileSync(new URL("contracts/dex/USDT.COM", REPO));
const poolCode = fs.readFileSync(new URL("contracts/dex/POOL.COM", REPO));

const chainId = await rpc("eth_chainId", []);
const feeData = await rpc("eth_gasPrice", []).catch(() => "0x0");
const gasPrice = BigInt(feeData === "0x0" ? 0 : feeData);

const rows = [];
rows.push(["USDT.COM, bytes", usdtCode.length]);
rows.push(["POOL.COM, bytes", poolCode.length]);
rows.push(["ROUTER.COM, bytes", fs.readFileSync(new URL("contracts/dex/ROUTER.COM", REPO)).length]);

const estimates = [
  ["getReserves()", selector("getReserves()"), []],
  ["balanceOf(address)", selector("balanceOf(address)"), [OWNER]],
  ["swapExactBnbForUsdt(uint256)", selector("swapExactBnbForUsdt(uint256)"), [SWAP_AMOUNT]],
];
for (const [name, data, args] of estimates) {
  const estimate = await rpc("eth_estimateGas", [{ to: POOL, from: OWNER, data: data + args.map((value) => BigInt(value).toString(16).padStart(64, "0")).join("") }, "latest"]);
  rows.push([`${name}, gas`, Number(BigInt(estimate)).toLocaleString("en-US")]);
}

const swapGas = await rpc("eth_estimateGas", [
  { to: POOL, from: OWNER, data: selector("swapExactBnbForUsdt(uint256)") + SWAP_AMOUNT.toString(16).padStart(64, "0") },
  "latest",
]);
rows.push(["swapExactUsdtForBnb(uint256), gas", Number(BigInt(await rpc("eth_estimateGas", [
  { to: ROUTER, from: OWNER, data: selector("swapExactUsdtForBnb(uint256)") + (10n ** 18n).toString(16).padStart(64, "0") },
  "latest",
]))).toLocaleString("en-US")]);
const price = await rpc("eth_gasPrice", []).catch(() => null);
const pricePerGas = price === null ? gasPrice : BigInt(price);
rows.push(["gas price of the settlement chain, gwei", ethers.formatUnits(pricePerGas, 9)]);
rows.push(["swap, BNB", ethers.formatEther(BigInt(swapGas) * pricePerGas)]);

console.log(`chain 32902 at ${rpcUrl} (chain ID ${chainId})\n`);
for (const [name, value] of rows) {
  console.log(`${name.padEnd(42)} ${value}`);
}

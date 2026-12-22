// The pool of the logical chain: it deploys the two DOS contracts, fills
// the pair and swaps the native asset for the token.
//
// The key never lives in the repository. It comes from the environment:
//   DEX_KEY   the private key of the account that owns the pool
import fs from "node:fs";
import { ethers } from "ethers";

const RPC = process.env.DEX_RPC ?? "http://127.0.0.1:8550";
const KEY = process.env.DEX_KEY;
if (!KEY) {
  throw new Error("Set DEX_KEY: the private key of the account that owns the pool.");
}
const REPO = new URL("../../", import.meta.url);

const provider = new ethers.JsonRpcProvider(RPC);
const wallet = new ethers.Wallet(KEY, provider);
const coder = ethers.AbiCoder.defaultAbiCoder();
const selector = (signature) => ethers.id(signature).slice(0, 10);

function encode(signature, args = []) {
  const types = signature
    .slice(signature.indexOf("(") + 1, signature.indexOf(")"))
    .split(",")
    .filter((type) => type.length > 0);
  return selector(signature) + coder.encode(types, args).slice(2);
}

const usdt = process.env.DEX_USDT_ADDRESS ?? "0x2d18185df25D7C429127e8Fa45169298aAD09DD2";
const pool = process.env.DEX_POOL_ADDRESS ?? "0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295";
const ZERO = "0x0000000000000000000000000000000000000000";

async function deploy(file, nonce) {
  const existing = await provider.send("eth_getCode", [file === "USDT.COM" ? usdt : pool, "latest"]).catch(() => "0x");
  if (existing !== "0x" && existing.length > 2) {
    console.log(`${file} уже на цепи — деплой пропущен`);
    return null;
  }
  const code = "0x" + fs.readFileSync(new URL(`contracts/dex/${file}`, REPO)).toString("hex");
  const transaction = await wallet.signTransaction({
    type: 2,
    chainId: 32902,
    nonce,
    to: null,
    value: 0,
    gasLimit: 1_000_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    data: code,
  });
  const hash = await provider.send("eth_sendRawTransaction", [transaction]);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const receipt = await provider.send("eth_getTransactionReceipt", [hash]);
  console.log(`деплой ${file} → контракт ${receipt.contractAddress} | блок ${receipt.blockNumber} | статус ${receipt.status}`);
  return receipt;
}

async function call(to, signature, args = [], value = 0n, label = signature) {
  const nonce = Number(await provider.send("eth_getTransactionCount", [wallet.address, "latest"]));
  const data = encode(signature, args);
  const transaction = await wallet.signTransaction({
    type: 2,
    chainId: 32902,
    nonce,
    to,
    value,
    gasLimit: 1_000_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    data,
  });
  const hash = await provider.send("eth_sendRawTransaction", [transaction]);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  const receipt = await provider.send("eth_getTransactionReceipt", [hash]);
  console.log(`${label} → статус ${receipt.status} | блок ${receipt.blockNumber} | логов ${receipt.logs.length}`);
  return receipt;
}

async function view(to, signature, args = [], types = ["uint256"]) {
  const data = encode(signature, args);
  const raw = await provider.send("eth_call", [{ to, data }, "latest"]);
  return raw === "0x" ? null : coder.decode(types, raw);
}

console.log("chainId:", (await provider.getNetwork()).chainId.toString(), "| голова:", await provider.send("eth_blockNumber", []));
console.log("кошелёк:", wallet.address, "| баланс:", ethers.formatEther(await provider.getBalance(wallet.address)), "BNB");

const fresh = (await provider.send("eth_getCode", [usdt, "latest"])) === "0x";
if (fresh) {
  await deploy("USDT.COM", 0);
  await deploy("POOL.COM", 1);

  await call(usdt, "mint(address,uint256)", [wallet.address, 20_000_000_000_000_000_000n], 0n, "mint 20 USDT");
  await call(pool, "initialize(address,address)", [ZERO, usdt], 0n, "initialize пара");
  await call(pool, "addLiquidity(uint256,uint256)", [50_000_000_000_000_000n, 20_000_000_000_000_000_000n], 0n, "addLiquidity 0.05 BNB + 20 USDT");

  const before = await view(pool, "getReserves()", [], ["uint256", "uint256"]);
  console.log("резервы до свопа: BNB", ethers.formatEther(before[0]), "| USDT", ethers.formatEther(before[1]));

  await call(pool, "swapExactBnbForUsdt(uint256)", [10_000_000_000_000_000n], 0n, "swap 0.01 BNB → USDT");
}

const after = await view(pool, "getReserves()", [], ["uint256", "uint256"]);
console.log("резервы после свопа: BNB", ethers.formatEther(after[0]), "| USDT", ethers.formatEther(after[1]));
console.log("баланс USDT кошелька:", ethers.formatEther((await view(usdt, "balanceOf(address)", [wallet.address]))[0]), "USDT");
console.log("totalSupply:", ethers.formatEther((await view(usdt, "totalSupply()"))[0]), "USDT");
console.log("decimals:", (await view(usdt, "decimals()"))[0].toString());

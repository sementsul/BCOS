// Утверждает в Safe транзакцию, которую предложил владелец из браузера.
//
// Safe хранит предложенные транзакции в своих событиях. Скрипт находит
// среди них замену владельца, считает её хэш и голосует за неё ключом
// комитета, чтобы оставалась одна кнопка в приложении.
//
//   DEPLOIER_PRIVATE_KEY  ключ, который платит газ
//   COMMITTEE_PRIVATE_KEY  ключ владельца Safe, который голосует
//   SAFE_ADDRESS          адрес Safe
import fs from "node:fs";
import { ethers } from "ethers";

const RPC = process.env.BSC_MAINNET_RPC_URL ?? "https://bsc-dataseed.binance.org";
const SAFE = process.env.SAFE_ADDRESS ?? "0x5A44f92e65f7a3bC9F14261d755249D29E9A544D";
const OLD_OWNER = process.env.OLD_OWNER ?? "0x679cbB58c3F041CA323162e843aaB56077446F67";
const NEW_OWNER = process.env.NEW_OWNER ?? "0xa9f552C0Ba2a0E766E7A979E0039e84F7f1c85cd";
const PAYER = process.env.DEPLOIER_PRIVATE_KEY;
const COMMITTEE = process.env.COMMITTEE_PRIVATE_KEY;

if (!PAYER) throw new Error("Set DEPLOIER_PRIVATE_KEY: the key that pays the gas.");
if (!COMMITTEE) throw new Error("Set COMMITTEE_PRIVATE_KEY: the owner key of the Safe that votes.");

const provider = new ethers.JsonRpcProvider(RPC);
const payer = new ethers.Wallet(PAYER, provider);
const committee = new ethers.Wallet(COMMITTEE, provider);

const abi = [
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function swapOwner(address,address,address)",
  "function getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256) view returns (bytes32)",
  "function approveHash(bytes32)",
  "function approvedHashes(address,bytes32) view returns (uint256)",
];
const safe = new ethers.Contract(SAFE, abi, provider);
const wanted = safe.interface.encodeFunctionData("swapOwner", [OLD_OWNER, NEW_OWNER, NEW_OWNER]);

const head = Number(await provider.getBlockNumber());
const from = head > 500 ? head - 500 : 0;
// The public endpoints of the chain limit the range of a request for logs,
// so the endpoints are tried one after another with a narrow range.
const endpoints = [
  RPC,
  "https://bsc.blockrazor.xyz",
  "https://bsc-rpc.publicnode.com",
];
let logs = [];
for (const endpoint of endpoints) {
  const endpointProvider = new ethers.JsonRpcProvider(endpoint);
  try {
    logs = await endpointProvider.getLogs({
      address: SAFE,
      fromBlock: from,
      toBlock: head,
      topics: [ethers.id("SafeTx(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256,uint256,bytes,address,uint256,uint256,uint256,address,uint256,uint256,uint256,uint256,address)")],
    });
    break;
  } catch (error) {
    console.log("эндпоинт", endpoint, "не ответил:", String(error.shortMessage ?? error.message).slice(0, 60));
  }
}
console.log("предложенных транзакций в Safe:", logs.length);

const topic = logs
  .map((log) => {
    try {
      return safe.interface.interface.parseLog(log)?.args;
    } catch {
      return null;
    }
  })
  .filter((args) => args !== null);

const match = topic.find((args) => {
  const data = args.data;
  return String(data).toLowerCase() === wanted.toLowerCase();
});
if (!match) {
  console.log("Предложенной замены владельца не найдено. Создайте её в приложении Safe.");
  process.exit(0);
}

const hash = await safe.getTransactionHash(
  match.to,
  match.value,
  match.data,
  match.operation,
  match.safeTxGas,
  match.baseGas,
  match.gasPrice,
  match.gasToken,
  match.refundReceiver,
  match.nonce,
);
console.log("транзакция найдена, хэш:", hash);
console.log("голос комитета до:", (await safe.approvedHashes(committee.address, hash)).toString());

const voting = new ethers.Contract(SAFE, abi, payer);
const receipt = await (await voting.connect(committee).approveHash(hash, {
  maxPriorityFeePerGas: 1_000_000_000n,
  maxFeePerGas: 2_000_000_000n,
})).wait();
console.log("approveHash → блок", receipt.blockNumber, "| tx", receipt.hash);
console.log("владельцы:", await safe.getOwners());
console.log("\nОсталось нажать Execute в приложении Safe.");
console.log("https://app.safe.global/home?safe=eth:" + SAFE + "&chain=bsc");

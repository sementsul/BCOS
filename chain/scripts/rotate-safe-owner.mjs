// Заменяет скомпрометированного владельца Safe новым деплоером.
//
// Safe голосует ончейн: владелец подтверждает хэш транзакции через
// approveHash, иSafe считает транзакцию принятой. Этот скрипт ставит
// половину голоса (ключ комитета), а владелец в браузере ставит вторую и
// отправляет транзакцию.
//
//   DEPLOIER_PRIVATE_KEY  ключ, который платит газ
//   COMMITTEE_PRIVATE_KEY  ключ владельца Safe, который голосует
//   SAFE_ADDRESS          адрес Safe
//   OLD_OWNER            скомпрометированный владелец
//   NEW_OWNER            новый владелец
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
];
const safe = new ethers.Contract(SAFE, abi, provider);

const owners = await safe.getOwners();
console.log("владельцы:", owners);
console.log("порог:", (await safe.getThreshold()).toString(), "| nonce:", (await safe.nonce()).toString());
if (!owners.some((owner) => owner.toLowerCase() === OLD_OWNER.toLowerCase())) {
  console.log("Скомпрометированный владелец уже не в списке — ротация не нужна.");
  process.exit(0);
}
if (!owners.some((owner) => owner.toLowerCase() === committee.address.toLowerCase())) {
  throw new Error("Ключ комитета не владеет Safe.");
}

const data = safe.interface.encodeFunctionData("swapOwner", [OLD_OWNER, NEW_OWNER, NEW_OWNER]);
const nonce = await safe.nonce();
const hash = await safe.getTransactionHash(
  SAFE,
  0,
  data,
  0,
  0,
  0,
  0,
  "0x0000000000000000000000000000000000000000",
  "0x0000000000000000000000000000000000000000",
  nonce,
);
console.log("\n=== транзакция Safe ===");
console.log("to:    " + SAFE);
console.log("value: 0");
console.log("data:  " + data);
console.log("hash:  " + hash);
console.log("\nголосующий ключ:", committee.address);

const voting = new ethers.Contract(SAFE, abi, payer);
const receipt = await (await voting.connect(committee).approveHash(hash, {
  maxFeePerGas: 5_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
})).wait();
console.log("approveHash → блок", receipt.blockNumber, "| tx", receipt.hash);

console.log("\nОсталось подписать в браузере и отправить:");
console.log("https://app.safe.global/new-tx?safe=eth:" + SAFE + "&chain=bsc");
console.log("to: " + SAFE + " | value: 0 | data: " + data);

// Publishes the pool of the logical chain to BSC mainnet.
//
// The DOS programs never run on BSC: the settlement chain carries their
// bytes as artifacts and their history as signed envelopes, and the logical
// chain 32902 executes them. This script writes both.
//
//   DEPLOYER_PRIVATE_KEY  the key that pays the gas on BSC mainnet
//   DOS_INBOX_ADDRESS     the inbox of the settlement chain
//   BSC_MAINNET_RPC_URL   the endpoint of BSC mainnet
//   DOS_LOGICAL_CHAIN_ID  the chain of the logical transactions, 32902
//   BCOS_RPC_URL          the logical endpoint, for the history guard
//   DEX_PUBLISH_HISTORY   "1" to publish the history even when the chain has
//                         already executed envelopes of the owner
//
// Usage:
//   node chain/scripts/publish-dex-mainnet.mjs
//
// The history of mainnet was published before this script learned the
// version 1.1.0 of the pool: the 201-byte pool of 1.0.0, the mint, the
// initialize, the addLiquidity and the swap are already in the inbox, and
// the 327-byte pool of 1.1.0 was added by the migration to chain ID 32902.
// A rerun would publish the 327-byte pool under the old artifact ID 1.0.0
// (the inbox would silently ignore the new bytes and the hash would not
// match the old publication) and would spend BSC gas on envelopes with
// logical nonces the chain has already used. The script therefore:
//
//   1. publishes the pool as POOL@1.1.0 (DEX_POOL_VERSION overrides it);
//   2. skips every artifact chunk that is already published;
//   3. skips the history when the owner of the pool has a non-zero nonce on
//      the logical chain, unless DEX_PUBLISH_HISTORY=1 is set explicitly.
import fs from "node:fs";
import { ethers } from "ethers";

const RPC = process.env.BSC_MAINNET_RPC_URL ?? "https://bsc-dataseed.binance.org";
const INBOX = process.env.DOS_INBOX_ADDRESS ?? "0x7678891dabd35E3ce41814702DA2AcFF49accF8C";
const LOGICAL_CHAIN_ID = BigInt(process.env.DOS_LOGICAL_CHAIN_ID ?? "32902");
const BCOS_RPC = process.env.BCOS_RPC_URL ?? "https://8086.sementsulms.workers.dev";
const REPO = new URL("../../", import.meta.url);

const USDT_VERSION = "1.0.0";
const POOL_VERSION = process.env.DEX_POOL_VERSION ?? "1.1.0";

const privateKey = process.env.DEPLOYER_PRIVATE_KEY ?? process.env.DEPLOIER_PRIVATE_KEY;
if (!privateKey) throw new Error("Set DEPLOYER_PRIVATE_KEY: the key that pays the gas.");

const provider = new ethers.JsonRpcProvider(RPC);
const wallet = new ethers.Wallet(privateKey, provider);
// The chain of the settlement refuses a transaction whose priority fee is
// below one gwei, and its base fee is far lower than that.
const FEES = {
  maxPriorityFeePerGas: 1_000_000_000n,
  maxFeePerGas: 2_000_000_000n,
};
const coder = ethers.AbiCoder.defaultAbiCoder();
const selector = (signature) => ethers.id(signature).slice(0, 10);

const usdt = process.env.DEX_USDT_ADDRESS ?? "0x2d18185df25D7C429127e8Fa45169298aAD09DD2";
const pool = process.env.DEX_POOL_ADDRESS ?? "0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295";
const ZERO = "0x0000000000000000000000000000000000000000";
const OWNER = process.env.DEX_PROVIDER ?? wallet.address;

function encode(signature, args = []) {
  const types = signature
    .slice(signature.indexOf("(") + 1, signature.indexOf(")"))
    .split(",")
    .filter((type) => type.length > 0);
  return selector(signature) + coder.encode(types, args).slice(2);
}

async function logicalNonce() {
  const response = await fetch(BCOS_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getTransactionCount",
      params: [OWNER, "latest"],
    }),
  });
  const payload = await response.json();
  if (payload.error !== undefined) {
    throw new Error(`The logical chain refused eth_getTransactionCount: ${payload.error.message}`);
  }
  return BigInt(payload.result);
}

async function publishArtifact(name, version, path) {
  const file = fs.readFileSync(new URL(path, REPO));
  const artifactId = ethers.keccak256(ethers.toUtf8Bytes(`${name}@${version}`));
  const artifactHash = ethers.keccak256(file);
  const chunkCount = Math.ceil(file.length / 12_000);
  console.log(
    `артефакт ${name}@${version}: ${file.length} Б, чанков ${chunkCount}, ` +
    `id ${artifactId}, hash ${artifactHash}`,
  );
  const inbox = new ethers.Contract(
    INBOX,
    [
      "function publishArtifact(bytes32,bytes32,uint32,uint32,bytes)",
      "function publishedChunks(bytes32) view returns (uint32)",
    ],
    wallet,
  );
  const published = Number(await inbox.publishedChunks(artifactId));
  if (published >= chunkCount) {
    console.log(`   все ${chunkCount} чанков уже опубликованы, публикация пропущена`);
    return { artifactId, artifactHash };
  }
  for (let index = published; index < chunkCount; index += 1) {
    const chunk = file.subarray(index * 12_000, Math.min((index + 1) * 12_000, file.length));
    const receipt = await (
      await inbox.publishArtifact(artifactId, artifactHash, index, chunkCount, chunk)
    ).wait();
    console.log(`   чанк ${index + 1}/${chunkCount} → блок ${receipt.blockNumber}, tx ${receipt.hash}`);
  }
  return { artifactId, artifactHash };
}

async function submitEnvelope(transaction) {
  const envelope = await wallet.signTransaction(transaction);
  const hash = ethers.keccak256(envelope);
  const inbox = new ethers.Contract(INBOX, ["function submitTransaction(bytes) returns (bytes32)"], wallet);
  const receipt = await (await inbox.submitTransaction(envelope)).wait();
  console.log(
    `   логический nonce ${transaction.nonce} → ${hash} | блок ${receipt.blockNumber}, tx ${receipt.hash}`,
  );
  return hash;
}

function logical({ to, data, value = 0n, nonce }) {
  return {
    type: 2,
    chainId: LOGICAL_CHAIN_ID,
    nonce,
    to,
    value,
    gasLimit: 1_000_000n,
    maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 1_000_000_000n,
    data,
  };
}

console.log("сеть:", (await provider.getNetwork()).chainId.toString(), "| платит:", wallet.address);
console.log("баланс:", ethers.formatEther(await provider.getBalance(wallet.address)), "BNB");
console.log("инбокс:", INBOX);

console.log("\n=== артефакты контрактов ===");
await publishArtifact("USDT", USDT_VERSION, "contracts/dex/USDT.COM");
await publishArtifact("POOL", POOL_VERSION, "contracts/dex/POOL.COM");

const nonce = await logicalNonce();
if (nonce > 0n && process.env.DEX_PUBLISH_HISTORY !== "1") {
  console.log(
    `\n=== история пула пропущена: владелец ${OWNER} уже исполнил ${nonce} транзакций на цепи ${LOGICAL_CHAIN_ID} ===`,
  );
  console.log("DEX_PUBLISH_HISTORY=1 включает публикацию истории явно.");
  process.exit(0);
}

console.log("\n=== история пула на цепи 32902 ===");
const usdtCode = "0x" + fs.readFileSync(new URL("contracts/dex/USDT.COM", REPO)).toString("hex");
const poolCode = "0x" + fs.readFileSync(new URL("contracts/dex/POOL.COM", REPO)).toString("hex");

// A deployment has an empty recipient; the logical chain reads that as a
// contract creation.
await submitEnvelope(logical({ to: null, data: usdtCode, nonce: 0 }));
await submitEnvelope(logical({ to: null, data: poolCode, nonce: 1 }));
await submitEnvelope(logical({
  to: usdt,
  data: encode("mint(address,uint256)", [OWNER, 20_000_000_000_000_000_000n]),
  nonce: 2,
}));
await submitEnvelope(logical({
  to: pool,
  data: encode("initialize(address,address)", [ZERO, usdt]),
  nonce: 3,
}));
await submitEnvelope(logical({
  to: pool,
  data: encode("addLiquidity(uint256,uint256)", [50_000_000_000_000_000n, 20_000_000_000_000_000_000n]),
  nonce: 4,
}));
await submitEnvelope(logical({
  to: pool,
  data: encode("swapExactBnbForUsdt(uint256)", [10_000_000_000_000_000n]),
  nonce: 5,
}));

console.log("\nготово: контракты и история пула опубликованы на BSC mainnet.");

// Publishes ROUTER@1.0.0 and deploys ROUTER.COM on chain 32902.
//
// The router is the door to the reverse direction of the swap of the pair:
// the token goes in and the native asset comes out. The pool contract of
// chain 32902 only knew the native asset for the token, so a bot could not
// sell the token into the pool when the pair is above the external price.
//
// The DOS program is never executed on BSC: the settlement chain carries its
// bytes as an artifact and its deployment as a signed envelope. The logical
// chain 32902 replays the envelope, which creates the contract at the CREATE
// address of the deployer nonce that is current on the chain.
//
//   DEPLOYER_PRIVATE_KEY   the key that signs and pays on BSC mainnet (required)
//   BSC_MAINNET_RPC_URL    the endpoint of BSC mainnet
//   DOS_INBOX_ADDRESS      the inbox of the settlement chain
//   DOS_LOGICAL_CHAIN_ID   the chain of the logical transaction, 32902
//   BCOS_RPC_URL           the logical endpoint, to read the current nonce
//
// Usage:
//   node chain/scripts/publish-router-mainnet.mjs --dry-run
//   node chain/scripts/publish-router-mainnet.mjs
//
// This script does not touch the pool address, POOL@1.1.0 or the
// BCOS_DEX_ADDRESSES configuration of the worker.
import fs from "node:fs";
import { ethers } from "ethers";

const RPC = process.env.BSC_MAINNET_RPC_URL ?? "https://bsc-dataseed.binance.org";
const INBOX = process.env.DOS_INBOX_ADDRESS ?? "0x7678891dabd35E3ce41814702DA2AcFF49accF8C";
const LOGICAL_CHAIN_ID = BigInt(process.env.DOS_LOGICAL_CHAIN_ID ?? "32902");
const BCOS_RPC = process.env.BCOS_RPC_URL ?? "https://8086.sementsulms.workers.dev";
const ARTIFACT_VERSION = process.env.ROUTER_ARTIFACT_VERSION ?? "1.0.0";
const ARTIFACT_NAME = "ROUTER";
const PROGRAM_PATH = "contracts/dex/ROUTER.COM";
const REPO = new URL("../../", import.meta.url);

const dryRun = process.argv.includes("--dry-run");
const skipArtifact = process.argv.includes("--skip-artifact");
const skipEnvelope = process.argv.includes("--skip-envelope");

const privateKey = process.env.DEPLOYER_PRIVATE_KEY;
if (!privateKey) throw new Error("Set DEPLOYER_PRIVATE_KEY: the key that pays the gas.");
if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error("DEPLOYER_PRIVATE_KEY must be a 32-byte hex key.");

const provider = new ethers.JsonRpcProvider(RPC, 56, { staticNetwork: true });
const wallet = new ethers.Wallet(privateKey, provider);
const code = fs.readFileSync(new URL(PROGRAM_PATH, REPO));
const codeHex = `0x${code.toString("hex")}`;
const artifactId = ethers.keccak256(ethers.toUtf8Bytes(`${ARTIFACT_NAME}@${ARTIFACT_VERSION}`));
const artifactHash = ethers.keccak256(codeHex);
const chunkCount = Math.ceil(code.length / 12_000);

const inbox = new ethers.Contract(INBOX, [
  "function publishedChunks(bytes32) view returns (uint32)",
  "function publishArtifact(bytes32 artifactId, bytes32 artifactHash, uint32 chunkIndex, uint32 chunkCount, bytes data)",
  "function submitTransaction(bytes envelope) returns (bytes32)",
], wallet);

async function logicalNonce() {
  const response = await fetch(BCOS_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getTransactionCount",
      params: [wallet.address, "latest"],
    }),
  });
  const payload = await response.json();
  if (payload.error !== undefined) {
    throw new Error(`The logical chain refused eth_getTransactionCount: ${payload.error.message}`);
  }
  return BigInt(payload.result);
}

async function main() {
  console.log("network:", (await provider.getNetwork()).chainId.toString(), "| payer:", wallet.address);
  console.log("balance:", ethers.formatEther(await provider.getBalance(wallet.address)), "BNB");
  console.log("program:", PROGRAM_PATH, code.length, "bytes,", chunkCount, "chunk(s)");
  console.log("artifact:", `${ARTIFACT_NAME}@${ARTIFACT_VERSION}`, artifactId, artifactHash);
  const logicalNonceValue = await logicalNonce();
  const createAddress = ethers.getCreateAddress({ from: wallet.address, nonce: Number(logicalNonceValue) });
  console.log("logical nonce:", logicalNonceValue.toString(), "| CREATE address:", createAddress);

  if (!skipArtifact) {
    const published = Number(await inbox.publishedChunks(artifactId));
    if (published >= chunkCount) {
      console.log(`artifact ${ARTIFACT_NAME}@${ARTIFACT_VERSION} is already published (${published}/${chunkCount})`);
    } else if (dryRun) {
      console.log("would publish the artifact,", chunkCount - published, "chunk(s)");
    } else {
      for (let index = published; index < chunkCount; index += 1) {
        const chunk = code.subarray(index * 12_000, Math.min((index + 1) * 12_000, code.length));
        const receipt = await (await inbox.publishArtifact(
          artifactId,
          artifactHash,
          index,
          chunkCount,
          `0x${chunk.toString("hex")}`,
        )).wait();
        console.log(`artifact chunk ${index + 1}/${chunkCount} -> block ${receipt.blockNumber}, tx ${receipt.hash}`);
      }
    }
  }

  if (!skipEnvelope) {
    const envelope = await wallet.signTransaction({
      type: 2,
      chainId: LOGICAL_CHAIN_ID,
      nonce: logicalNonceValue,
      to: null,
      value: 0n,
      gasLimit: 1_000_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      data: codeHex,
    });
    const logicalHash = ethers.keccak256(envelope);
    console.log("logical transaction hash:", logicalHash);
    if (dryRun) {
      console.log("would submit the envelope, bytes:", ethers.getBytes(envelope).length);
    } else {
      const receipt = await (await inbox.submitTransaction(envelope)).wait();
      console.log(`carrier confirmed: block ${receipt.blockNumber}, tx ${receipt.hash}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

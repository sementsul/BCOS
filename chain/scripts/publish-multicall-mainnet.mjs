// Publishes MULTICALL@1.0.0 and deploys MULTICALL.COM on chain 32902.
//
// The DOS program is never executed on BSC: the settlement chain carries its
// bytes as an artifact and its deployment as a signed envelope. The logical
// chain 32902 replays the envelope, which creates the contract at the CREATE
// address of nonce 6.
//
//   DEPLOYER_PRIVATE_KEY   the key that signs and pays on BSC mainnet (required)
//   BSC_MAINNET_RPC_URL    the endpoint of BSC mainnet
//   DOS_INBOX_ADDRESS      the inbox of the settlement chain
//   DOS_LOGICAL_CHAIN_ID   the chain of the logical transaction, 32902
//   MULTICALL_ARTIFACT_VERSION  the version of the artifact, 1.0.0
//
// Usage:
//   node chain/scripts/publish-multicall-mainnet.mjs --dry-run
//   node chain/scripts/publish-multicall-mainnet.mjs
//
// This script does not touch POOL@1.0.0, the pool address, or the
// BCOS_DEX_ADDRESSES configuration of the worker. The nonce of the logical
// deployment is 6; the CREATE address is published in deployments/.
import fs from "node:fs";
import { ethers } from "ethers";

const RPC = process.env.BSC_MAINNET_RPC_URL ?? "https://bsc-dataseed.binance.org";
const INBOX = process.env.DOS_INBOX_ADDRESS ?? "0x7678891dabd35E3ce41814702DA2AcFF49accF8C";
const LOGICAL_CHAIN_ID = BigInt(process.env.DOS_LOGICAL_CHAIN_ID ?? "32902");
const LOGICAL_NONCE = 6n;
const ARTIFACT_VERSION = process.env.MULTICALL_ARTIFACT_VERSION ?? "1.0.0";
const ARTIFACT_NAME = "MULTICALL";
const PROGRAM_PATH = "contracts/dex/MULTICALL.COM";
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
const createAddress = ethers.getCreateAddress({ from: wallet.address, nonce: Number(LOGICAL_NONCE) });

const inbox = new ethers.Contract(INBOX, [
  "function publishedChunks(bytes32) view returns (uint32)",
  "function publishArtifact(bytes32 artifactId, bytes32 artifactHash, uint32 chunkIndex, uint32 chunkCount, bytes data)",
  "function submitTransaction(bytes envelope) returns (bytes32)",
], wallet);

console.log("network:", (await provider.getNetwork()).chainId.toString(), "| payer:", wallet.address);
console.log("balance:", ethers.formatEther(await provider.getBalance(wallet.address)), "BNB");
console.log("program:", PROGRAM_PATH, code.length, "bytes,", chunkCount, "chunk(s)");
console.log("artifact:", `${ARTIFACT_NAME}@${ARTIFACT_VERSION}`, artifactId, artifactHash);
console.log("logical nonce:", LOGICAL_NONCE.toString(), "| CREATE address:", createAddress);
console.log("dry run:", dryRun);

async function waitFor(label, action) {
  const tx = await action();
  console.log(`${label}: tx ${tx.hash} (nonce ${tx.nonce})`);
  const receipt = await tx.wait();
  console.log(`${label}: block ${receipt.blockNumber}, status ${receipt.status}, gas ${receipt.gasUsed}`);
  if (receipt.status !== 1) throw new Error(`${label} reverted.`);
  return receipt;
}

const result = {
  artifactId,
  artifactHash,
  artifactBlock: null,
  artifactTx: null,
  logicalHash: null,
  logicalEnvelopeTx: null,
  logicalEnvelopeBlock: null,
  createAddress,
  artifacts: {},
};

if (skipArtifact) {
  console.log("artifact step skipped");
} else {
  const already = Number(await inbox.publishedChunks(artifactId));
  if (already > 0) {
    console.log(`artifact already published (${already} chunk(s)); skipping`);
  } else if (dryRun) {
    console.log(`dry run: would publish ${chunkCount} chunk(s) of ${PROGRAM_PATH}`);
  } else {
    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = code.subarray(index * 12_000, Math.min((index + 1) * 12_000, code.length));
      const receipt = await waitFor(
        `publishArtifact chunk ${index + 1}/${chunkCount}`,
        () => inbox.publishArtifact(artifactId, artifactHash, index, chunkCount, `0x${chunk.toString("hex")}`),
      );
      result.artifactBlock = receipt.blockNumber;
      result.artifactTx = receipt.hash;
    }
  }
}

// The deployment envelope: a creation at logical nonce 6 with the program as
// its data. The chain 32902 derives the address from the sender and the nonce.
const envelope = await wallet.signTransaction({
  type: 2,
  chainId: LOGICAL_CHAIN_ID,
  nonce: LOGICAL_NONCE,
  to: null,
  value: 0n,
  gasLimit: 1_000_000n,
  maxFeePerGas: 2_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
  data: codeHex,
});
result.logicalHash = ethers.keccak256(envelope);
console.log("logical envelope:", result.logicalHash, "| bytes:", (envelope.length - 2) / 2);

if (skipEnvelope) {
  console.log("envelope step skipped");
} else if (dryRun) {
  console.log("dry run: would submit the logical deployment envelope");
} else {
  const receipt = await waitFor("submitTransaction", () => inbox.submitTransaction(envelope));
  result.logicalEnvelopeTx = receipt.hash;
  result.logicalEnvelopeBlock = receipt.blockNumber;
}

console.log("\nresult:");
console.log(JSON.stringify(result, null, 2));
if (!dryRun) {
  console.log("\nrecord artifactBlock:", result.artifactBlock ?? "unchanged (already published)");
  console.log("record deployBlock: 7 (logical block of the deployment)");
  console.log("record createAddress:", createAddress);
}

const fs = require("node:fs/promises");
const { ethers, network } = require("hardhat");

async function main() {
  const inboxAddress = process.env.DOS_INBOX_ADDRESS;
  const artifactPath = process.env.DOS_ARTIFACT_PATH;
  const artifactName = process.env.DOS_ARTIFACT_NAME;
  const artifactVersion = process.env.DOS_ARTIFACT_VERSION;

  if (!process.env.DEPLOYER_PRIVATE_KEY) {
    throw new Error("Set DEPLOYER_PRIVATE_KEY in the current shell before publishing.");
  }
  if (!inboxAddress || !ethers.isAddress(inboxAddress)) {
    throw new Error("Set DOS_INBOX_ADDRESS to the deployed DosInbox contract address.");
  }
  if (!artifactPath || !artifactName || !artifactVersion) {
    throw new Error(
      "Set DOS_ARTIFACT_PATH, DOS_ARTIFACT_NAME, and DOS_ARTIFACT_VERSION before publishing.",
    );
  }
  const isLocal = network.name === "hardhat" || network.name === "localhost";
  if (isLocal && process.env.BCOS_ALLOW_LOCAL_DEPLOY !== "1") {
    throw new Error(
      "Artifact publication on a local network requires BCOS_ALLOW_LOCAL_DEPLOY=1.",
    );
  }
  if (!isLocal && network.name !== "bscTestnet") {
    throw new Error("Artifact publication is restricted to bscTestnet in this script.");
  }

  const actualNetwork = await ethers.provider.getNetwork();
  if (!isLocal && actualNetwork.chainId !== 97n) {
    throw new Error(`Expected BSC testnet chain ID 97, got ${actualNetwork.chainId}.`);
  }

  const file = await fs.readFile(artifactPath);
  if (file.length === 0) throw new Error("Refusing to publish an empty artifact.");

  const inbox = await ethers.getContractAt("DosInbox", inboxAddress);
  const maxChunkBytes = Number(await inbox.MAX_CHUNK_BYTES());
  const maxChunkCount = Number(await inbox.MAX_CHUNK_COUNT());
  const chunkCount = Math.ceil(file.length / maxChunkBytes);
  if (chunkCount > maxChunkCount) {
    throw new Error(`Artifact needs ${chunkCount} chunks; contract limit is ${maxChunkCount}.`);
  }

  const artifactHash = ethers.keccak256(file);
  const artifactId = ethers.keccak256(
    ethers.toUtf8Bytes(`${artifactName}@${artifactVersion}`),
  );
  console.log(`Network: ${network.name} (chain ID ${actualNetwork.chainId})`);
  console.log(`Artifact ID: ${artifactId}`);
  console.log(`Artifact hash: ${artifactHash}`);
  console.log(`Bytes: ${file.length}; chunks: ${chunkCount}`);

  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    const start = chunkIndex * maxChunkBytes;
    const chunk = file.subarray(start, Math.min(start + maxChunkBytes, file.length));
    const transaction = await inbox.publishArtifact(
      artifactId,
      artifactHash,
      chunkIndex,
      chunkCount,
      chunk,
    );
    const receipt = await transaction.wait();
    if (receipt === null || receipt.status !== 1) {
      throw new Error(`Artifact chunk ${chunkIndex} was not confirmed successfully.`);
    }

    console.log(`Confirmed chunk ${chunkIndex + 1}/${chunkCount}: ${receipt.hash}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

const fs = require("node:fs/promises");
const { ethers, network } = require("hardhat");
const { withRetry } = require("./rpc-retry.cjs");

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
  const isLocal = ["hardhat", "localhost", "bcosLocal"].includes(network.name);
  if (isLocal && process.env.BCOS_ALLOW_LOCAL_DEPLOY !== "1") {
    throw new Error(
      "Artifact publication on a local network requires BCOS_ALLOW_LOCAL_DEPLOY=1.",
    );
  }
  if (!isLocal && network.name !== "bscTestnet" && network.name !== "bscMainnet") {
    throw new Error("Artifact publication is restricted to the BSC networks in this script.");
  }

  const actualNetwork = await ethers.provider.getNetwork();
  const expectedChainId = network.name === "bscMainnet" ? 56n : 97n;
  if (!isLocal && actualNetwork.chainId !== expectedChainId) {
    throw new Error(`Expected BSC chain ID ${expectedChainId}, got ${actualNetwork.chainId}.`);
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

  // A publication is resumable: chunks that already reached the chain are not
  // sent again, because the manifest counts the published chunks.
  const published = new Set();
  const onChain = Number(await inbox.publishedChunks(artifactId));
  if (onChain > 0) {
    for (let index = 0; index < chunkCount; index += 1) {
      if (await inbox.chunkPublished(artifactId, index)) {
        published.add(index);
      }
    }
    if (published.size !== onChain) {
      throw new Error(
        `The chain reports ${onChain} published chunks, but ${published.size} could be located.`,
      );
    }
  }
  if (published.size > 0) {
    console.log(`Resuming: ${published.size} chunks are already on chain.`);
  }

  // The BSC testnet enforces a minimum priority fee, and the default from the
  // provider can sit below it, so the fees are set explicitly with a margin.
  const floor = 150000000n;
  let fees = {};
  const refreshFees = async () => {
    const feeData = await ethers.provider.getFeeData();
    const tip = feeData.maxPriorityFeePerGas ?? 0n;
    const maxFee = feeData.maxFeePerGas ?? 0n;
    fees = {
      maxPriorityFeePerGas: tip > floor ? tip : floor,
      maxFeePerGas: maxFee > floor * 4n ? maxFee : floor * 4n,
    };
  };
  await refreshFees();
  console.log(
    `Fees: priority ${ethers.formatUnits(fees.maxPriorityFeePerGas, 9)} gwei, ` +
      `max ${ethers.formatUnits(fees.maxFeePerGas, 9)} gwei`,
  );

  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    if (published.has(chunkIndex)) {
      console.log(`Chunk ${chunkIndex + 1}/${chunkCount}: already published, skipping.`);
      continue;
    }
    const start = chunkIndex * maxChunkBytes;
    const chunk = file.subarray(start, Math.min(start + maxChunkBytes, file.length));
    const transaction = await withRetry(
      () => inbox.publishArtifact(
        artifactId,
        artifactHash,
        chunkIndex,
        chunkCount,
        chunk,
        fees,
      ),
      {
        label: `chunk ${chunkIndex + 1}/${chunkCount}`,
        onRetry: async (message) => {
          if (/gas price below minimum|intrinsic gas too low|replacement fee/i.test(message)) {
            await refreshFees();
          }
        },
      },
    );
    const receipt = await withRetry(() => transaction.wait(), {
      label: `chunk ${chunkIndex + 1}/${chunkCount} receipt`,
    });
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

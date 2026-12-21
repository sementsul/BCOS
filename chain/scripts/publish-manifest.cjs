const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const path = require("node:path");
const { ethers, network } = require("hardhat");
const { withRetry } = require("./rpc-retry.cjs");

/**
 * Publishes the network manifest: the versioned list of artifacts, the DOS
 * base-image commitment, the state schema and the VM version.
 *
 * The manifest is what tells a node which code it is supposed to run. It is
 * published after the artifacts themselves, so that every digest it commits
 * to is already available on chain.
 */
async function main() {
  const manifestAddress = process.env.DOS_MANIFEST_ADDRESS;
  const artifactsPath = process.env.DOS_MANIFEST_ARTIFACTS;
  const version = process.env.DOS_MANIFEST_VERSION;
  const stateSchema = process.env.DOS_STATE_SCHEMA;
  const vmVersion = process.env.DOS_VM_VERSION;
  const dosImageCommitment = process.env.DOS_IMAGE_COMMITMENT;
  const licenseNoticePath = process.env.DOS_LICENSE_NOTICE_FILE;

  if (!process.env.DEPLOYER_PRIVATE_KEY) {
    throw new Error("Set DEPLOYER_PRIVATE_KEY in the current shell before publishing.");
  }
  if (!manifestAddress || !ethers.isAddress(manifestAddress)) {
    throw new Error("Set DOS_MANIFEST_ADDRESS to the deployed NetworkManifest address.");
  }
  if (!artifactsPath || !version || !stateSchema || !vmVersion || !dosImageCommitment) {
    throw new Error(
      "Set DOS_MANIFEST_ARTIFACTS, DOS_MANIFEST_VERSION, DOS_STATE_SCHEMA, " +
        "DOS_VM_VERSION and DOS_IMAGE_COMMITMENT before publishing.",
    );
  }
  if (!licenseNoticePath) {
    throw new Error(
      "Set DOS_LICENSE_NOTICE_FILE to the license notice file that covers the " +
        "published artifacts. The notice is stored on chain so every copy carries it.",
    );
  }
  if (!/^[1-9][0-9]*$/.test(version)) {
    throw new Error("DOS_MANIFEST_VERSION must be a positive decimal integer.");
  }
  if (!/^[1-9][0-9]*$/.test(vmVersion)) {
    throw new Error("DOS_VM_VERSION must be a positive decimal integer.");
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(stateSchema) || !/^0x[0-9a-fA-F]{64}$/.test(dosImageCommitment)) {
    throw new Error("DOS_STATE_SCHEMA and DOS_IMAGE_COMMITMENT must be 32-byte hex values.");
  }
  const isLocal = ["hardhat", "localhost", "bcosLocal"].includes(network.name);
  if (isLocal && process.env.BCOS_ALLOW_LOCAL_DEPLOY !== "1") {
    throw new Error(
      "Manifest publication on a local network requires BCOS_ALLOW_LOCAL_DEPLOY=1.",
    );
  }
  if (!isLocal && network.name !== "bscTestnet" && network.name !== "bscMainnet") {
    throw new Error("Manifest publication is restricted to the BSC networks in this script.");
  }

  const actualNetwork = await ethers.provider.getNetwork();
  const expectedChainId = network.name === "bscMainnet" ? 56n : 97n;
  if (!isLocal && actualNetwork.chainId !== expectedChainId) {
    throw new Error(`Expected BSC chain ID ${expectedChainId}, got ${actualNetwork.chainId}.`);
  }

  const raw = await fs.readFile(artifactsPath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("DOS_MANIFEST_ARTIFACTS must be a JSON file.");
  }
  if (!Array.isArray(parsed.artifacts) || parsed.artifacts.length === 0) {
    throw new Error("The manifest file must contain a non-empty artifacts array.");
  }

  const artifacts = parsed.artifacts.map((artifact) => {
    const filePath = artifact.path;
    if (typeof filePath !== "string") throw new Error("Each artifact needs a path.");
    const relativeToManifest = path.resolve(path.dirname(artifactsPath), filePath);
    const relativeToCwd = path.resolve(process.cwd(), filePath);
    return {
      ...artifact,
      absolutePath: fsSync.existsSync(relativeToManifest) ? relativeToManifest : relativeToCwd,
    };
  });

  const resolved = [];
  for (const artifact of artifacts) {
    const bytes = await fs.readFile(artifact.absolutePath);
    const artifactHash = ethers.keccak256(bytes);
    const artifactId = ethers.keccak256(
      ethers.toUtf8Bytes(`${artifact.name}@${artifact.version}`),
    );
    if (artifact.artifactHash !== undefined && artifact.artifactHash !== artifactHash) {
      throw new Error(
        `Artifact ${artifact.name} hash mismatch: expected ${artifact.artifactHash}, computed ${artifactHash}.`,
      );
    }
    resolved.push({
      artifactId,
      artifactHash,
      chunkCount: artifact.chunkCount,
      sizeBytes: bytes.length,
    });
  }

  const licenseNotice = (await fs.readFile(licenseNoticePath, "utf8")).trim();
  if (licenseNotice.length === 0) {
    throw new Error("The license notice file is empty.");
  }

  const manifest = await ethers.getContractAt("NetworkManifest", manifestAddress);
  const publisher = await ethers.getSigners().then((signers) => signers[0].address);
  if ((await manifest.publisher()).toLowerCase() !== publisher.toLowerCase()) {
    throw new Error(
      `The deployer is not the manifest publisher; call setPublisher first or use the publisher key.`,
    );
  }

  const inboxAddress = process.env.DOS_INBOX_ADDRESS;
  if (!inboxAddress || !ethers.isAddress(inboxAddress)) {
    throw new Error("Set DOS_INBOX_ADDRESS so the manifest can be checked against the inbox.");
  }
  const inbox = await ethers.getContractAt("DosInbox", inboxAddress);

  // A manifest must not commit to an artifact that was never published, or a
  // node would wait forever for chunks that do not exist.
  for (const artifact of resolved) {
    const published = Number(
      await withRetry(() => inbox.publishedChunks(artifact.artifactId), {
        label: `published chunk count for ${artifact.artifactId}`,
      }),
    );
    if (published !== artifact.chunkCount) {
      throw new Error(
        `Artifact ${artifact.artifactId} has ${published} published chunks on chain, ` +
          `but the manifest declares ${artifact.chunkCount}.`,
      );
    }
    console.log(`  on-chain chunks for ${artifact.artifactId}: ${published}`);
  }

  console.log(`Network: ${network.name} (chain ID ${actualNetwork.chainId})`);
  console.log(`Manifest version: ${version}`);
  console.log(`State schema: ${stateSchema}`);
  console.log(`VM version: ${vmVersion}`);
  console.log(`DOS image commitment: ${dosImageCommitment}`);
  console.log(`License notice: ${licenseNotice.split("\n")[0]} (${licenseNotice.length} bytes)`);
  for (const artifact of resolved) {
    console.log(
      `  ${artifact.artifactId} ${artifact.artifactHash} chunks=${artifact.chunkCount} bytes=${artifact.sizeBytes}`,
    );
  }

  const transaction = await withRetry(
    () => manifest.publishManifest(
      version,
      stateSchema,
      vmVersion,
      dosImageCommitment,
      licenseNotice,
      resolved,
    ),
    { label: "publish manifest" },
  );
  const receipt = await withRetry(() => transaction.wait(), { label: "manifest receipt" });
  if (receipt === null || receipt.status !== 1) {
    throw new Error("The manifest transaction was not confirmed successfully.");
  }
  console.log(`Manifest confirmed: ${receipt.hash}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

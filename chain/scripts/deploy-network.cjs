const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ethers, network } = require("hardhat");
const { deployContracts } = require("./deploy-contracts.cjs");
const { withRetry } = require("./rpc-retry.cjs");

/**
 * Stands up the whole network on one chain and reports what it created.
 *
 * It deploys the inbox, the manifest and the committee bridge, publishes the
 * DOS base image in chunks, publishes the manifest with the licence notice
 * and reads the result back from the chain.
 *
 * The RPC endpoint of the chain comes from the hardhat network configuration,
 * so an endpoint that is not the public one is used by setting the matching
 * environment variable before the run.
 *
 * Usage:
 *   node chain/scripts/deploy-network.cjs --network <hardhat network>
 */
async function main() {
  const args = process.argv.slice(2);
  let target = network.name;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--network") target = args[index + 1];
  }

  const keysPath = process.env.DOS_TESTNET_KEYS;
  if (!keysPath) {
    throw new Error("Set DOS_TESTNET_KEYS to the key file.");
  }
  const keys = JSON.parse(fs.readFileSync(keysPath, "utf8"));
  const artifactPath = process.env.DOS_TESTNET_ARTIFACT;
  const manifestPath = process.env.DOS_TESTNET_MANIFEST;
  if (!artifactPath || !manifestPath) {
    throw new Error("Set DOS_TESTNET_ARTIFACT and DOS_TESTNET_MANIFEST.");
  }

  const provider = ethers.provider;
  const actual = await provider.getNetwork();
  const signer = new ethers.Wallet(keys.deployer.privateKey, provider);
  const balance = await provider.getBalance(signer.address);
  if (balance === 0n) {
    throw new Error("The deployer has no balance on this chain. Fund it first.");
  }

  const localChainId = Number(process.env.DOS_TESTNET_LOCAL_CHAIN_ID ?? actual.chainId.toString());
  const remoteChainId = Number(process.env.DOS_TESTNET_REMOTE_CHAIN_ID ?? "8086");
  const remoteToken = process.env.DOS_TESTNET_REMOTE_TOKEN;
  const validators = keys.validators.map((validator) => validator.address);

  console.log(JSON.stringify({
    network: target,
    chainId: actual.chainId.toString(),
    rpc: provider._getConnection().url ?? "unknown",
    deployer: signer.address,
    balance: ethers.formatEther(balance),
  }, null, 2));

  const deployed = await deployContracts({
    signer,
    validators,
    threshold: Math.min(2, validators.length),
    localChainId,
    remoteChainId,
    localToken: "auto",
    remoteToken,
    finalityConfirmations: Number(process.env.BRIDGE_FINALITY_CONFIRMATIONS ?? 15),
  });

  const image = fs.readFileSync(artifactPath);
  const imageCommitment = ethers.keccak256(image);
  const chunkCount = Math.ceil(image.length / 12_000);

  const env = {
    DEPLOYER_PRIVATE_KEY: keys.deployer.privateKey,
    DOS_INBOX_ADDRESS: deployed.inbox,
    DOS_MANIFEST_ADDRESS: deployed.manifest,
    DOS_ARTIFACT_PATH: artifactPath,
    DOS_ARTIFACT_NAME: process.env.DOS_ARTIFACT_NAME ?? "msdos4",
    DOS_ARTIFACT_VERSION: process.env.DOS_ARTIFACT_VERSION ?? "4.0.0",
    DOS_MANIFEST_ARTIFACTS: manifestPath,
    DOS_MANIFEST_VERSION: "1",
    DOS_STATE_SCHEMA: "0x0000000000000000000000000000000000000000000000000000000000000001",
    DOS_VM_VERSION: "1",
    DOS_IMAGE_COMMITMENT: imageCommitment,
    DOS_ARTIFACT_HASH: imageCommitment,
    DOS_ARTIFACT_CHUNK_COUNT: String(chunkCount),
    DOS_LICENSE_NOTICE_FILE:
      process.env.DOS_LICENSE_NOTICE_FILE
      ?? path.join(__dirname, "..", "..", "docs", "msdos-mit-notice.txt"),
  };

  console.log(JSON.stringify({
    dosInbox: deployed.inbox,
    networkManifest: deployed.manifest,
    bcosBridge: deployed.bridge,
    bridgeToken: deployed.bridgeToken,
    imageCommitment,
    chunkCount,
  }, null, 2));

  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  for (const script of ["publish-artifact.cjs", "publish-manifest.cjs", "verify-manifest.cjs"]) {
    console.log(`\n=== ${script} ===`);
    const result = spawnSync(
      npx,
      ["hardhat", "run", path.join(__dirname, script), "--network", target],
      { stdio: "inherit", env: { ...process.env, ...env }, shell: process.platform === "win32" },
    );
    if (result.status !== 0) {
      throw new Error(`${script} failed with exit code ${result.status}.`);
    }
  }

  console.log("\nNetwork ready.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

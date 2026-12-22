const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { ethers, network } = require("hardhat");
const { deployContracts } = require("./deploy-contracts.cjs");

/**
 * Runs the whole testnet publication in one go:
 *
 *   deploy the contracts, publish the DOS base image in chunks, publish the
 *   manifest with the licence notice, and read the result back from the chain.
 *
 * The secret keys come from a key file outside the repository. Only the
 * public validator addresses are ever sent to a contract.
 *
 * Usage:
 *   node chain/scripts/publish-testnet.cjs \
 *     --keys <testnet-keys.json> \
 *     --artifact <msdos4-144.img> \
 *     --manifest <manifest.json> \
 *     [--network bscTestnet]
 */
function parseArgs(argv) {
  // Hardhat 2 does not forward extra arguments to the script, so the
  // parameters arrive through the environment.
  const options = {
    network: process.env.DOS_TESTNET_NETWORK ?? "bscTestnet",
    keys: process.env.DOS_TESTNET_KEYS,
    artifact: process.env.DOS_TESTNET_ARTIFACT,
    manifest: process.env.DOS_TESTNET_MANIFEST,
    notice: process.env.DOS_TESTNET_NOTICE,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--keys") options.keys = path.resolve(argv[++index]);
    else if (arg === "--artifact") options.artifact = path.resolve(argv[++index]);
    else if (arg === "--manifest") options.manifest = path.resolve(argv[++index]);
    else if (arg === "--network") options.network = argv[++index];
    else if (arg === "--notice") options.notice = path.resolve(argv[++index]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  for (const name of ["keys", "artifact", "manifest"]) {
    if (!options[name]) {
      throw new Error(
        `Missing ${name}. Set DOS_TESTNET_KEYS, DOS_TESTNET_ARTIFACT and DOS_TESTNET_MANIFEST, ` +
        "or pass --keys, --artifact and --manifest.",
      );
    }
    options[name] = path.resolve(options[name]);
  }
  if (options.notice !== undefined) options.notice = path.resolve(options.notice);
  return options;
}

function runHardhat(script, env, targetNetwork) {
  console.log(`\n=== ${script} ===`);
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const result = spawnSync(
    npx,
    ["hardhat", "run", path.join(__dirname, script), "--network", targetNetwork],
    { stdio: "inherit", env: { ...process.env, ...env }, shell: process.platform === "win32" },
  );
  if (result.status !== 0) {
    throw new Error(`${script} failed with exit code ${result.status}.`);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const keys = JSON.parse(fs.readFileSync(options.keys, "utf8"));
  if (!keys.deployer?.privateKey || !Array.isArray(keys.validators)) {
    throw new Error("The key file does not have the expected shape.");
  }

  const actual = await ethers.provider.getNetwork();
  if (network.name !== options.network) {
    throw new Error(
      `This script must run on the target network: it is on ${network.name}, but ${options.network} was requested. ` +
      "Launch it with: npx hardhat run scripts/publish-testnet.cjs --network " + options.network + " ...",
    );
  }
  const expectedChainIds = {
    bscTestnet: 97n,
    bscMainnet: 56n,
    baseSepolia: 84532n,
    hardhat: 32902n,
    bcosLocal: 32902n,
    localhost: 31337n,
  };
  const expectedChainId = expectedChainIds[options.network];
  if (expectedChainId === undefined) {
    throw new Error(`Unknown target network: ${options.network}.`);
  }
  if (actual.chainId !== expectedChainId) {
    throw new Error(
      `Expected chain ID ${expectedChainId} on ${options.network}, got ${actual.chainId}.`,
    );
  }

  const deployer = new ethers.Wallet(keys.deployer.privateKey, ethers.provider);
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(JSON.stringify({
    network: network.name,
    chainId: actual.chainId.toString(),
    deployer: deployer.address,
    balance: ethers.formatEther(balance),
  }, null, 2));
  if (balance === 0n) {
    throw new Error("The deployer has no testnet BNB. Fund it from the faucet first.");
  }

  const validators = keys.validators.map((validator) => validator.address);
  const localChainId = Number(process.env.DOS_TESTNET_LOCAL_CHAIN_ID ?? "97");
  const remoteChainId = Number(process.env.DOS_TESTNET_REMOTE_CHAIN_ID ?? "32902");
  const remoteToken = process.env.DOS_TESTNET_REMOTE_TOKEN;
  let deployed;
  const reuseInbox = process.env.DOS_INBOX_ADDRESS;
  const reuseManifest = process.env.DOS_MANIFEST_ADDRESS;
  if (reuseInbox && reuseManifest) {
    // Resume an interrupted publication without deploying the contracts again.
    deployed = { inbox: reuseInbox, manifest: reuseManifest, bridge: null, bridgeToken: null };
    console.log(`Reusing DosInbox ${deployed.inbox} and NetworkManifest ${deployed.manifest}.`);
  } else {
    deployed = await deployContracts({
      signer: deployer,
      reuseInbox,
      validators,
      threshold: Math.min(2, validators.length),
      localChainId,
      remoteChainId,
      localToken: "auto",
      remoteToken,
      finalityConfirmations: 15,
    });
  }

  const image = fs.readFileSync(options.artifact);
  const imageCommitment = ethers.keccak256(image);
  const chunkCount = Math.ceil(image.length / 12_000);

  const env = {
    DEPLOYER_PRIVATE_KEY: keys.deployer.privateKey,
    DOS_INBOX_ADDRESS: deployed.inbox,
    DOS_MANIFEST_ADDRESS: deployed.manifest,
    DOS_ARTIFACT_PATH: options.artifact,
    DOS_ARTIFACT_NAME: "msdos4",
    DOS_ARTIFACT_VERSION: "4.0.0",
    DOS_MANIFEST_ARTIFACTS: options.manifest,
    DOS_MANIFEST_VERSION: "1",
    DOS_STATE_SCHEMA: "0x0000000000000000000000000000000000000000000000000000000000000001",
    DOS_VM_VERSION: "1",
    DOS_IMAGE_COMMITMENT: imageCommitment,
    DOS_ARTIFACT_HASH: imageCommitment,
    DOS_ARTIFACT_CHUNK_COUNT: String(chunkCount),
    DOS_LICENSE_NOTICE_FILE: options.notice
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

  runHardhat("publish-artifact.cjs", env, options.network);
  runHardhat("publish-manifest.cjs", env, options.network);
  runHardhat("verify-manifest.cjs", env, options.network);

  console.log("\nTestnet publication finished.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

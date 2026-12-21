const { ethers, network } = require("hardhat");

async function main() {
  if (!process.env.DEPLOYER_PRIVATE_KEY && network.name !== "hardhat") {
    throw new Error("Set DEPLOYER_PRIVATE_KEY in the current shell before deploying.");
  }

  const expectedChainIds = {
    bscTestnet: 97n,
    bscMainnet: 56n,
    hardhat: 31337n,
    localhost: 31337n,
  };
  const expectedChainId = expectedChainIds[network.name];
  if (expectedChainId === undefined) {
    throw new Error(`Refusing deployment on unexpected network: ${network.name}`);
  }
  const isLocal = network.name === "hardhat" || network.name === "localhost";
  if (isLocal && process.env.BCOS_ALLOW_LOCAL_DEPLOY !== "1") {
    throw new Error(
      "Deployment on a local network requires BCOS_ALLOW_LOCAL_DEPLOY=1.",
    );
  }

  const actualNetwork = await ethers.provider.getNetwork();
  if (actualNetwork.chainId !== expectedChainId) {
    throw new Error(
      `Network mismatch: expected chain ID ${expectedChainId}, got ${actualNetwork.chainId}.`,
    );
  }

  const inbox = await ethers.deployContract("DosInbox");
  await inbox.waitForDeployment();
  const deploymentTransaction = inbox.deploymentTransaction();
  if (deploymentTransaction === null) {
    throw new Error("Contract deployment transaction is unavailable.");
  }
  const deploymentReceipt = await deploymentTransaction.wait();
  if (deploymentReceipt === null || deploymentReceipt.status !== 1) {
    throw new Error("DosInbox deployment was not confirmed successfully.");
  }

  const manifest = await ethers.deployContract("NetworkManifest", [
    await ethers.getSigners().then((signers) => signers[0].address),
  ]);
  await manifest.waitForDeployment();

  let bridge = null;
  let bridgeToken = null;
  if (process.env.BRIDGE_VALIDATORS && process.env.BRIDGE_LOCAL_TOKEN) {
    const validators = process.env.BRIDGE_VALIDATORS.split(",")
      .map((value) => value.trim())
      .filter((value) => value !== "")
      .map((value) => ethers.getAddress(value.toLowerCase()));
    if (validators.length === 0) {
      throw new Error("BRIDGE_VALIDATORS must list the validator public keys.");
    }
    const threshold = Number(process.env.BRIDGE_THRESHOLD ?? validators.length);
    const localChainId = Number(process.env.BRIDGE_LOCAL_CHAIN_ID ?? expectedChainId);
    const remoteChainId = Number(process.env.BRIDGE_REMOTE_CHAIN_ID ?? 8086);
    const finality = Number(process.env.BRIDGE_FINALITY_CONFIRMATIONS ?? 15);
    const declaredToken = process.env.BRIDGE_LOCAL_TOKEN;
    if (declaredToken === "auto") {
      const token = await ethers.deployContract("MockToken");
      await token.waitForDeployment();
      bridgeToken = await token.getAddress();
    } else {
      bridgeToken = ethers.getAddress(declaredToken.toLowerCase());
    }
    bridge = await ethers.deployContract("BcosBridge", [
      validators,
      threshold,
      localChainId,
      remoteChainId,
      bridgeToken,
      (process.env.BRIDGE_REMOTE_TOKEN ?? bridgeToken).toLowerCase(),
      finality,
    ]);
    await bridge.waitForDeployment();
  }

  console.log(`Network: ${network.name} (chain ID ${actualNetwork.chainId})`);
  console.log(`DosInbox: ${await inbox.getAddress()}`);
  console.log(`NetworkManifest: ${await manifest.getAddress()}`);
  if (bridge !== null) {
    console.log(`BcosBridge: ${await bridge.getAddress()}`);
    console.log(`Bridge local token: ${bridgeToken}`);
  } else {
    console.log("BcosBridge: not deployed (set BRIDGE_VALIDATORS and BRIDGE_LOCAL_TOKEN)");
  }
  console.log(`Deployment transaction: ${deploymentReceipt.hash}`);
  console.log(`Deployment block: ${deploymentReceipt.blockNumber}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

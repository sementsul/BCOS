const { ethers, network } = require("hardhat");
const { deployContracts } = require("./deploy-contracts.cjs");

async function main() {
  if (!process.env.DEPLOYER_PRIVATE_KEY && network.name !== "hardhat") {
    throw new Error("Set DEPLOYER_PRIVATE_KEY in the current shell before deploying.");
  }

  const expectedChainIds = {
    bscTestnet: 97n,
    bscMainnet: 56n,
    baseSepolia: 84532n,
    hardhat: 32902n,
    localhost: 31337n,
    bcosLocal: 32902n,
  };
  const expectedChainId = expectedChainIds[network.name];
  if (expectedChainId === undefined) {
    throw new Error(`Refusing deployment on unexpected network: ${network.name}`);
  }
  const isLocal =
    network.name === "hardhat" || network.name === "localhost" || network.name === "bcosLocal";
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

  const validators = (process.env.BRIDGE_VALIDATORS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value !== "");

  // The inbox and the manifest can already be published, so the bridge can
  // be deployed on its own.
  const bridgeOnly = process.env.BRIDGE_ONLY === "1";

  const deployed = await deployContracts({
    skipInbox: bridgeOnly,
    skipManifest: bridgeOnly,
    owner: process.env.BRIDGE_OWNER,
    validators,
    threshold: Number(process.env.BRIDGE_THRESHOLD ?? validators.length),
    // The local chain ID is the chain the contract is deployed on. It is
    // taken from the network itself, so that a bridge can never claim a
    // chain it does not live on.
    localChainId: Number(actualNetwork.chainId),
    remoteChainId: Number(process.env.BRIDGE_REMOTE_CHAIN_ID ?? 32902),
    localToken: process.env.BRIDGE_LOCAL_TOKEN,
    remoteToken: process.env.BRIDGE_REMOTE_TOKEN,
    finalityConfirmations: Number(process.env.BRIDGE_FINALITY_CONFIRMATIONS ?? 15),
  });

  console.log(`Network: ${network.name} (chain ID ${actualNetwork.chainId})`);
  if (deployed.inbox !== undefined) console.log(`DosInbox: ${deployed.inbox}`);
  if (deployed.manifest !== undefined) console.log(`NetworkManifest: ${deployed.manifest}`);
  if (deployed.bridge !== null) {
    console.log(`BcosBridge: ${deployed.bridge}`);
    console.log(`Bridge local token: ${deployed.bridgeToken}`);
  } else {
    console.log("BcosBridge: not deployed (set BRIDGE_VALIDATORS and BRIDGE_LOCAL_TOKEN)");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

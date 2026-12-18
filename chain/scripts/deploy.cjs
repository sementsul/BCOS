const { ethers, network } = require("hardhat");

async function main() {
  if (!process.env.DEPLOYER_PRIVATE_KEY) {
    throw new Error("Set DEPLOYER_PRIVATE_KEY in the current shell before deploying.");
  }

  const expectedChainIds = {
    bscTestnet: 97n,
    bscMainnet: 56n,
  };
  const expectedChainId = expectedChainIds[network.name];
  if (expectedChainId === undefined) {
    throw new Error(`Refusing deployment on unexpected network: ${network.name}`);
  }

  const actualNetwork = await ethers.provider.getNetwork();
  if (actualNetwork.chainId !== expectedChainId) {
    throw new Error(
      `Network mismatch: expected chain ID ${expectedChainId}, got ${actualNetwork.chainId}.`,
    );
  }

  const inbox = await ethers.deployContract("DosInbox");
  await inbox.waitForDeployment();

  console.log(`Network: ${network.name} (chain ID ${actualNetwork.chainId})`);
  console.log(`DosInbox: ${await inbox.getAddress()}`);
  console.log(`Deployment transaction: ${inbox.deploymentTransaction()?.hash}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

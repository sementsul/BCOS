const { ethers } = require("hardhat");

/**
 * Deploys the network contracts and returns their addresses.
 *
 * The same function backs the `deploy.cjs` command line and the testnet
 * publication pipeline, so both paths deploy exactly the same contracts.
 */
async function deployContracts(options = {}) {
  const validators = (options.validators ?? [])
    .map((value) => ethers.getAddress(String(value).toLowerCase()));
  const threshold = Number(options.threshold ?? validators.length);
  const localChainId = Number(options.localChainId ?? 56);
  const remoteChainId = Number(options.remoteChainId ?? 32902);
  const finality = Number(options.finalityConfirmations ?? 15);

  // The signer is explicit so that the deployment works even when the
  // hardhat network has no configured accounts.
  const signer = options.signer ?? (await ethers.getSigners())[0];
  if (signer === undefined) {
    throw new Error("No signer is available for the deployment.");
  }
  const publisher = await signer.getAddress();

  // An existing inbox can be reused, which keeps the published chunks and
  // avoids paying for a second publication of the same artifact.
  let inboxAddress = options.reuseInbox;
  if (inboxAddress === undefined && options.skipInbox !== true) {
    const inbox = await ethers.deployContract("DosInbox", [], signer);
    await inbox.waitForDeployment();
    inboxAddress = await inbox.getAddress();
  }

  let manifestAddress = options.reuseManifest;
  if (manifestAddress === undefined && options.skipManifest !== true) {
    const manifest = await ethers.deployContract("NetworkManifest", [publisher], signer);
    await manifest.waitForDeployment();
    manifestAddress = await manifest.getAddress();
  }

  // The owner of the bridge, which in production is a multisig.
  const owner = options.owner ?? (await signer.getAddress());
  let bridge = null;
  let bridgeToken = null;
  if (validators.length > 0) {
    if (threshold === 0 || threshold > validators.length) {
      throw new Error("The threshold must be between one and the validator count.");
    }
    if (localChainId === 0 || remoteChainId === 0 || localChainId === remoteChainId) {
      throw new Error("The two chain IDs must differ and must not be zero.");
    }
    const declaredToken = options.localToken;
    if (declaredToken === undefined || declaredToken === "auto") {
      const token = await ethers.deployContract("MockToken", [], signer);
      await token.waitForDeployment();
      bridgeToken = await token.getAddress();
    } else {
      bridgeToken = ethers.getAddress(declaredToken.toLowerCase());
    }
    const remoteToken = options.remoteToken === undefined || options.remoteToken === "auto"
      ? bridgeToken
      : ethers.getAddress(options.remoteToken.toLowerCase());
    bridge = await ethers.deployContract("BcosBridge", [
      owner,
      validators,
      threshold,
      localChainId,
      remoteChainId,
      bridgeToken,
      remoteToken,
      finality,
    ], signer);
    await bridge.waitForDeployment();
  }

  return {
    inbox: inboxAddress,
    manifest: manifestAddress,
    bridge: bridge === null ? null : await bridge.getAddress(),
    bridgeToken,
  };
}

module.exports = { deployContracts };

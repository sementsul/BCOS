const { ethers, artifacts } = require("hardhat");

/**
 * End-to-end bridge check against a local chain:
 *
 *   1. a user deposits into the bridge on the "source" chain;
 *   2. the relayer signs the corresponding release with the validator key;
 *   3. the release is executed on the destination chain and the funds arrive.
 *
 * Both "chains" are the same local node here, with different chain IDs, which
 * is enough to exercise the signature, nonce and replay logic.
 */
const VALIDATOR_KEY = process.env.BRIDGE_VALIDATOR_PRIVATE_KEY
  ?? "0x4f3edf983ac636a65a842ce7c78d9aa706d3b113bce9c46f30d7d21715b23b1d";
const VALIDATOR_ADDRESS = new ethers.Wallet(VALIDATOR_KEY).address;
const BSC_CHAIN_ID = 97;
const BASE_CHAIN_ID = 8453;
const RECIPIENT = "0x3333333333333333333333333333333333333333";

async function main() {
  const [user] = await ethers.getSigners();
  const token = await ethers.deployContract("MockToken");
  await token.waitForDeployment();
  const tokenAddress = await token.getAddress();

  const bridgeArtifact = await artifacts.readArtifact("BcosBridge");
  const factory = new ethers.ContractFactory(bridgeArtifact.abi, bridgeArtifact.bytecode, user);
  const bridge = await factory.deploy(
    VALIDATOR_ADDRESS,
    BSC_CHAIN_ID,
    BASE_CHAIN_ID,
    tokenAddress,
    "0x2222222222222222222222222222222222222222",
  );
  await bridge.waitForDeployment();

  const amount = 1000n;
  await token.mint(user.address, amount);
  await token.approve(await bridge.getAddress(), amount);
  await (await bridge.deposit(RECIPIENT, amount)).wait();

  // The destination side holds the liquidity for the incoming transfer.
  await token.mint(await bridge.getAddress(), amount);

  const sourceBlockHash = ethers.keccak256(ethers.toUtf8Bytes("finalized base block"));
  const message = {
    sourceChainId: BigInt(BASE_CHAIN_ID),
    sourceBlockHash,
    sourceLogIndex: 0,
    recipient: RECIPIENT,
    token: tokenAddress,
    amount,
    destinationNonce: 0n,
  };
  const digest = await bridge.digest(message);
  const signature = await new ethers.Wallet(VALIDATOR_KEY).signingKey.sign(digest);

  const receipt = await (await bridge.release(message, signature.serialized)).wait();
  if (receipt.status !== 1) throw new Error("Release failed.");
  if ((await token.balanceOf(RECIPIENT)) !== amount) {
    throw new Error("Recipient did not receive the bridged amount.");
  }

  console.log(JSON.stringify({
    bridge: await bridge.getAddress(),
    token: tokenAddress,
    validator: VALIDATOR_ADDRESS,
    sourceChainId: BASE_CHAIN_ID,
    sourceBlockHash,
    released: amount.toString(),
    recipientBalance: (await token.balanceOf(RECIPIENT)).toString(),
    transactionHash: receipt.hash,
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

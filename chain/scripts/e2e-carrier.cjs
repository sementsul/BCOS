const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers, artifacts } = require("hardhat");

// The standard Hardhat development accounts. They are used only against a
// local node; a real carrier operator uses its own key.
const WALLET_KEY = process.env.BCOS_WALLET_PRIVATE_KEY
  ?? "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const RELAYER_KEY = process.env.DEPLOYER_PRIVATE_KEY
  ?? "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

/**
 * End-to-end check of the carrier path against a local chain:
 *
 *   1. a wallet signs a logical BCOS transaction (chain ID 32902);
 *   2. the relayer publishes the envelope through `DosInbox.submitTransaction`;
 *   3. the emitted event carries `keccak256(envelope)` as the logical hash.
 *
 * The wallet key never touches the carrier call: only the relayer key signs the
 * carrier transaction.
 */
async function main() {
  const provider = ethers.provider;
  const wallet = new ethers.Wallet(WALLET_KEY, provider);
  const relayer = new ethers.Wallet(RELAYER_KEY, provider);

  const artifact = await artifacts.readArtifact("DosInbox");
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, relayer);
  const inbox = await factory.deploy();
  await inbox.waitForDeployment();

  const logicalChainId = 32902n;
  const envelope = await wallet.signTransaction({
    type: 2,
    chainId: logicalChainId,
    nonce: 0,
    maxPriorityFeePerGas: 1_000_000_000n,
    maxFeePerGas: 2_000_000_000n,
    gasLimit: 100_000n,
    to: "0x3333333333333333333333333333333333333333",
    value: 0n,
    data: "0x",
  });
  const envelopeBytes = ethers.getBytes(envelope);
  const logicalHash = ethers.keccak256(envelopeBytes);

  const receipt = await (await inbox.submitTransaction(envelopeBytes)).wait();
  if (receipt.status !== 1) throw new Error("Carrier transaction failed.");

  const logs = receipt.logs.map((log) => inbox.interface.parseLog(log));
  const transactionEvent = logs.find((log) => log.name === "DosTransaction");
  if (transactionEvent === undefined) throw new Error("DosTransaction event missing.");
  if (transactionEvent.args.logicalTransactionHash !== logicalHash) {
    throw new Error("Emitted logical hash does not match keccak256(envelope).");
  }
  if (transactionEvent.args.sender.toLowerCase() !== relayer.address.toLowerCase()) {
    throw new Error("Carrier submitter is not the relayer.");
  }

  const envelopePath = path.join(os.tmpdir(), "bcos-envelope.txt");
  fs.writeFileSync(envelopePath, envelope);
  console.log(JSON.stringify({
    inbox: await inbox.getAddress(),
    wallet: wallet.address,
    relayer: relayer.address,
    logicalChainId: logicalChainId.toString(),
    logicalTransactionHash: logicalHash,
    envelopePath,
    carrierTransactionHash: receipt.hash,
    carrierBlockNumber: receipt.blockNumber,
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

const fs = require("node:fs/promises");
const { ethers, network } = require("hardhat");

/**
 * Publishes an already signed BCOS logical transaction into the BSC
 * `DosInbox` as a carrier transaction.
 *
 * Trust model:
 * - The logical transaction is signed by the user's wallet. This script never
 *   sees, requests or forwards a user private key.
 * - The carrier transaction is signed by the relayer operator's own key, and
 *   pays the BSC gas for publishing the envelope.
 * - The logical transaction hash is `keccak256(envelope)`, which is exactly
 *   what the Worker verifies before deriving any state.
 */
async function main() {
  const inboxAddress = process.env.DOS_INBOX_ADDRESS;
  const envelopePath = process.env.BCOS_ENVELOPE_PATH;
  const expectedChainId = process.env.BCOS_LOGICAL_CHAIN_ID ?? "32902";

  if (!process.env.DEPLOYER_PRIVATE_KEY) {
    throw new Error("Set DEPLOYER_PRIVATE_KEY for the carrier submitter, not for the user.");
  }
  if (!inboxAddress || !ethers.isAddress(inboxAddress)) {
    throw new Error("Set DOS_INBOX_ADDRESS to the deployed DosInbox contract address.");
  }
  if (!envelopePath) {
    throw new Error("Set BCOS_ENVELOPE_PATH to the file with the signed logical transaction.");
  }
  if (!/^[1-9][0-9]*$/.test(expectedChainId)) {
    throw new Error("BCOS_LOGICAL_CHAIN_ID must be a positive decimal integer.");
  }
  if (network.name === "localhost" && process.env.BCOS_ALLOW_LOCAL_CARRIER !== "1") {
    throw new Error(
      "Carrier submission on a local node requires BCOS_ALLOW_LOCAL_CARRIER=1.",
    );
  }
  if (network.name !== "bscTestnet" && network.name !== "localhost") {
    throw new Error("Carrier submission is restricted to bscTestnet in this script.");
  }

  const actualNetwork = await ethers.provider.getNetwork();
  if (network.name === "bscTestnet" && actualNetwork.chainId !== 97n) {
    throw new Error(`Expected BSC testnet chain ID 97, got ${actualNetwork.chainId}.`);
  }

  const raw = (await fs.readFile(envelopePath)).toString("utf8").trim();
  if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(raw)) {
    throw new Error("The logical envelope must be 0x-prefixed hex bytes.");
  }
  const envelope = ethers.getBytes(raw);
  if (envelope.length === 0 || envelope.length > 12_000) {
    throw new Error("The logical envelope violates the inbox contract size limits.");
  }

  const logicalHash = ethers.keccak256(envelope);
  const chainId = BigInt(expectedChainId);
  if (envelope[0] === 0x02) {
    // EIP-1559: chain ID lives in the typed payload.
    if (envelope.length < 34) throw new Error("The EIP-1559 envelope is truncated.");
    const envelopeChainId = BigInt(
      `0x${Buffer.from(envelope.subarray(14, 22)).toString("hex")}`,
    );
    if (envelopeChainId !== chainId) {
      throw new Error(`Envelope chain ID ${envelopeChainId} does not match ${chainId}.`);
    }
  } else {
    throw new Error(
      "Only EIP-1559 envelopes (0x02) are accepted by this carrier script; " +
        "legacy envelopes must be converted before publication.",
    );
  }

  console.log(`Network: ${network.name} (chain ID ${actualNetwork.chainId})`);
  console.log(`Logical chain ID: ${chainId}`);
  console.log(`Logical transaction hash: ${logicalHash}`);
  console.log(`Envelope bytes: ${envelope.length}`);
  console.log(`Carrier submitter: ${await ethers.getSigners().then((s) => s[0].address)}`);

  const inbox = await ethers.getContractAt("DosInbox", inboxAddress);
  const expectedSelector = inbox.interface.getFunction("submitTransaction").selector;
  const calldata = inbox.interface.encodeFunctionData("submitTransaction", [envelope]);
  if (!calldata.startsWith(expectedSelector)) {
    throw new Error("DosInbox ABI does not expose submitTransaction(bytes).");
  }
  const transaction = await inbox.submitTransaction(envelope);
  const receipt = await transaction.wait();
  if (receipt === null || receipt.status !== 1) {
    throw new Error("The carrier transaction was not confirmed successfully.");
  }
  console.log(`Carrier confirmed: ${receipt.hash}`);
  console.log(
    "The logical transaction becomes canonical only after the carrier block is finalized.",
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

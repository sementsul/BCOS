const { ethers, artifacts } = require("hardhat");

/**
 * Signs a cross-chain release with the validator key and submits it on the
 * destination chain.
 *
 * The validator secret never appears in a transaction: only the signature
 * does, and the destination contract verifies it against the public key that
 * was deployed on both chains.
 */
async function main() {
  const destinationRpc = process.env.BRIDGE_DESTINATION_RPC;
  const destinationBridge = process.env.BRIDGE_DESTINATION_ADDRESS;
  const validatorKey = process.env.BRIDGE_VALIDATOR_PRIVATE_KEY;
  const sourceChainId = process.env.BRIDGE_SOURCE_CHAIN_ID;
  const sourceBlockHash = process.env.BRIDGE_SOURCE_BLOCK_HASH;
  const sourceLogIndex = process.env.BRIDGE_SOURCE_LOG_INDEX;
  const recipient = process.env.BRIDGE_RECIPIENT;
  const token = process.env.BRIDGE_TOKEN;
  const amount = process.env.BRIDGE_AMOUNT;
  const destinationNonce = process.env.BRIDGE_DESTINATION_NONCE ?? "0";

  if (!destinationRpc || !destinationBridge || !validatorKey) {
    throw new Error(
      "Set BRIDGE_DESTINATION_RPC, BRIDGE_DESTINATION_ADDRESS and BRIDGE_VALIDATOR_PRIVATE_KEY.",
    );
  }
  if (!sourceChainId || !sourceBlockHash || !sourceLogIndex || !recipient || !token || !amount) {
    throw new Error(
      "Set BRIDGE_SOURCE_CHAIN_ID, BRIDGE_SOURCE_BLOCK_HASH, BRIDGE_SOURCE_LOG_INDEX, " +
        "BRIDGE_RECIPIENT, BRIDGE_TOKEN and BRIDGE_AMOUNT.",
    );
  }
  if (!/^[1-9][0-9]*$/.test(sourceChainId)) {
    throw new Error("BRIDGE_SOURCE_CHAIN_ID must be a positive decimal integer.");
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(sourceBlockHash)) {
    throw new Error("BRIDGE_SOURCE_BLOCK_HASH must be a 32-byte hex block hash.");
  }
  if (!/^[0-9]+$/.test(sourceLogIndex)) {
    throw new Error("BRIDGE_SOURCE_LOG_INDEX must be a decimal integer.");
  }
  if (!/^[0-9]+$/.test(amount)) {
    throw new Error("BRIDGE_AMOUNT must be a decimal integer.");
  }

  const provider = new ethers.JsonRpcProvider(destinationRpc);
  const validator = new ethers.Wallet(validatorKey, provider);
  const artifact = await artifacts.readArtifact("BcosBridge");
  const bridge = new ethers.Contract(destinationBridge, artifact.abi, validator);

  const message = {
    sourceChainId: BigInt(sourceChainId),
    sourceBlockHash,
    sourceLogIndex: Number(sourceLogIndex),
    recipient,
    token,
    amount: BigInt(amount),
    destinationNonce: BigInt(destinationNonce),
  };

  const digest = await bridge.digest(message);
  const signature = await validator.signingKey.sign(digest);
  const serialized = signature.serialized;
  const recovered = ethers.recoverAddress(digest, signature);
  const expected = await bridge.validator();
  if (recovered.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(
      `The validator key recovers ${recovered}, but the bridge expects ${expected}.`,
    );
  }

  const transaction = await bridge.release(message, serialized);
  const receipt = await transaction.wait();
  if (receipt.status !== 1) throw new Error("The release transaction failed.");

  console.log(JSON.stringify({
    destinationBridge,
    sourceChainId: sourceChainId,
    sourceBlockHash,
    sourceLogIndex: Number(sourceLogIndex),
    destinationNonce: Number(destinationNonce),
    amount: amount.toString(),
    transactionHash: receipt.hash,
    blockNumber: receipt.blockNumber,
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

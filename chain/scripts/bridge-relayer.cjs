const { ethers, artifacts } = require("hardhat");
const { withRetry } = require("./rpc-retry.cjs");

/**
 * Signs a cross-chain release with the validator committee and submits it on
 * the destination chain.
 *
 * The flow mirrors the contract:
 *
 *   1. the source chain's latest block hash is anchored on the destination
 *      with a threshold of validator signatures;
 *   2. the anchor has to be buried under `finalityConfirmations` blocks on the
 *      destination before the release is allowed;
 *   3. the release message is signed by the same threshold and submitted.
 *
 * The validator secrets never appear in a transaction: only the signatures do,
 * and the destination contract verifies them against the public keys that were
 * deployed on both chains.
 */
async function main() {
  const destinationRpc = process.env.BRIDGE_DESTINATION_RPC;
  const destinationBridge = process.env.BRIDGE_DESTINATION_ADDRESS;
  const sourceRpc = process.env.BRIDGE_SOURCE_RPC;
  const sourceChainId = process.env.BRIDGE_SOURCE_CHAIN_ID;
  const sourceBlockHash = process.env.BRIDGE_SOURCE_BLOCK_HASH;
  const sourceLogIndex = process.env.BRIDGE_SOURCE_LOG_INDEX ?? "0";
  const recipient = process.env.BRIDGE_RECIPIENT;
  const token = process.env.BRIDGE_TOKEN;
  const amount = process.env.BRIDGE_AMOUNT;
  const destinationNonce = process.env.BRIDGE_DESTINATION_NONCE ?? "0";
  const validatorKeys = (process.env.BRIDGE_VALIDATOR_KEYS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value !== "");

  if (!destinationRpc || !destinationBridge || validatorKeys.length === 0) {
    throw new Error(
      "Set BRIDGE_DESTINATION_RPC, BRIDGE_DESTINATION_ADDRESS and BRIDGE_VALIDATOR_KEYS.",
    );
  }
  if (!sourceChainId || !recipient || !token || !amount) {
    throw new Error(
      "Set BRIDGE_SOURCE_CHAIN_ID, BRIDGE_RECIPIENT, BRIDGE_TOKEN and BRIDGE_AMOUNT.",
    );
  }
  if (!/^[1-9][0-9]*$/.test(amount) || !/^[0-9]+$/.test(destinationNonce)) {
    throw new Error("BRIDGE_AMOUNT and BRIDGE_DESTINATION_NONCE must be decimal integers.");
  }

  const provider = new ethers.JsonRpcProvider(destinationRpc);
  const artifact = await artifacts.readArtifact("BcosBridge");
  const validators = validatorKeys.map((key) => new ethers.Wallet(key, provider));
  // The validators only sign. The transaction is sent and paid for by the
  // relayer, so the committee keys never need gas.
  const relayerKey = process.env.BRIDGE_RELAYER_PRIVATE_KEY ?? validatorKeys[0];
  const relayer = new ethers.Wallet(relayerKey, provider);
  const bridge = new ethers.Contract(destinationBridge, artifact.abi, relayer);

  const threshold = Number(await bridge.threshold());
  if (validators.length < threshold) {
    throw new Error(
      `The bridge needs ${threshold} validator signatures, but only ${validators.length} keys were given.`,
    );
  }
  const registered = [];
  for (const validator of validators) {
    if (await bridge.isValidator(validator.address)) {
      registered.push(validator);
    }
  }
  if (registered.length < threshold) {
    throw new Error(
      `Only ${registered.length} of the given keys are registered on the bridge.`,
    );
  }

  const source = sourceRpc === undefined ? null : new ethers.JsonRpcProvider(sourceRpc);
  let blockHash = sourceBlockHash;
  let blockNumber = null;
  if (blockHash === undefined) {
    if (source === null) {
      throw new Error("Set BRIDGE_SOURCE_BLOCK_HASH or BRIDGE_SOURCE_RPC.");
    }
    const block = await withRetry(() => source.getBlock("latest"), { label: "source block" });
    blockHash = block.hash;
    blockNumber = block.number;
  }

  const sign = async (digest, count) => {
    const signatures = [];
    for (let index = 0; index < count; index += 1) {
      const signature = await registered[index].signingKey.sign(digest);
      signatures.push(signature.serialized);
    }
    return signatures;
  };

  // 1. Anchor the source block on the destination chain.
  const domain = await bridge.MESSAGE_DOMAIN();
  const localChainId = await bridge.localChainId();
  const remoteChainId = await bridge.remoteChainId();
  const anchorDigest = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "uint64", "uint64", "uint64", "bytes32", "string"],
      [domain, localChainId, remoteChainId, sourceChainId, blockHash, "checkpoint"],
    ),
  );
  const anchorSignatures = await sign(anchorDigest, threshold);
  const anchorReceipt = await withRetry(
    () => bridge.anchorCheckpoint(sourceChainId, blockHash, anchorSignatures),
    { label: "anchor checkpoint" },
  );
  const anchorBlock = await withRetry(() => provider.getBlockNumber(), { label: "anchor block" });

  // 2. Wait until the anchor is buried under the required depth.
  const finality = Number(await bridge.finalityConfirmations());
  let current = anchorBlock;
  while (current < anchorBlock + finality) {
    const missing = anchorBlock + finality - current;
    // A local chain only advances when something is mined, so the depth is
    // produced there. A public chain advances on its own.
    try {
      await provider.send("hardhat_mine", [`0x${missing.toString(16)}`]);
    } catch {
      // The endpoint does not support mining, so it has to advance by itself.
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
    current = await withRetry(() => provider.getBlockNumber(), { label: "destination block" });
    if (current < anchorBlock + finality) {
      console.log(`  waiting for finality: ${current}/${anchorBlock + finality}`);
    }
  }

  // 3. Release the message.
  const message = {
    sourceChainId: BigInt(sourceChainId),
    sourceBlockHash: blockHash,
    sourceLogIndex: Number(sourceLogIndex),
    recipient,
    token,
    amount: BigInt(amount),
    destinationNonce: BigInt(destinationNonce),
  };
  const digest = await bridge.digest(message);
  const releaseSignatures = await sign(digest, threshold);
  const releaseReceipt = await withRetry(
    () => bridge.release(message, releaseSignatures),
    { label: "release" },
  );

  const tokenContract = new ethers.Contract(token, ["function balanceOf(address) view returns (uint256)"], provider);
  // A public endpoint can still serve the state from before the release, so
  // the balance is read again after a short wait.
  let balance = await tokenContract.balanceOf(recipient);
  for (let attempt = 0; attempt < 10 && balance === 0n; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    balance = await tokenContract.balanceOf(recipient);
  }

  console.log(JSON.stringify({
    destinationChainId: (await provider.getNetwork()).chainId.toString(),
    destinationBridge,
    sourceChainId,
    sourceBlockHash: blockHash,
    sourceBlockNumber: blockNumber,
    anchoredAtBlock: anchorBlock,
    finalityConfirmations: finality,
    validatorsUsed: registered.slice(0, threshold).map((validator) => validator.address),
    threshold,
    released: amount,
    recipientBalance: balance.toString(),
    anchorTransaction: anchorReceipt.hash,
    releaseTransaction: releaseReceipt.hash,
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

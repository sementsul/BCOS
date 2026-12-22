const fs = require("node:fs");
const { ethers } = require("hardhat");

/**
 * Relays a deposit of the logical chain to the settlement chain.
 *
 * The deposit is a DOS contract of chain 32902. It announces itself with an
 * event that carries the recipient and the value, and the event sits in a
 * receipt of a block of the logical chain. The relayer takes that block as
 * the source of truth, signs the message with the validator keys, anchors
 * the block hash on the settlement chain, waits until the anchor is buried
 * under the required depth and releases the value to the recipient.
 *
 * The logical chain is read through its own RPC, which is the worker: it
 * serves the blocks, the receipts and the events of chain 32902 as they were
 * derived from the settlement chain.
 *
 * Usage, through the environment because hardhat does not pass arguments to
 * a script:
 *   BRIDGE_SOURCE_RPC        the RPC of the logical chain
 *   BRIDGE_SOURCE_CHAIN_ID   the chain id of the logical chain, 32902
 *   BRIDGE_DESTINATION_RPC   the RPC of the settlement chain
 *   BRIDGE_DESTINATION_ADDRESS   the bridge on the settlement chain
 *   BRIDGE_TOKEN             the asset that is moved, the zero address for the
 *                            native asset of the settlement chain
 *   BRIDGE_RECIPIENT         the recipient of the bridged value
 *   BRIDGE_AMOUNT            the value to release
 *   BRIDGE_DESTINATION_NONCE the nonce of the message on the settlement chain
 *   BRIDGE_VALIDATOR_KEYS    the keys of the committee, separated by commas
 *   BRIDGE_RELAYER_PRIVATE_KEY  the key that pays the gas
 */

const DEPOSIT_TOPIC = "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d3c460751c2402c5c5cc9109c";

function readEnvironment() {
  const required = [
    "BRIDGE_SOURCE_RPC",
    "BRIDGE_SOURCE_CHAIN_ID",
    "BRIDGE_DESTINATION_RPC",
    "BRIDGE_DESTINATION_ADDRESS",
    "BRIDGE_TOKEN",
    "BRIDGE_RECIPIENT",
    "BRIDGE_AMOUNT",
    "BRIDGE_DESTINATION_NONCE",
    "BRIDGE_VALIDATOR_KEYS",
  ];
  const values = {};
  for (const name of required) {
    const value = process.env[name];
    if (value === undefined || value === "") {
      throw new Error(`Set ${name}.`);
    }
    values[name] = value;
  }
  return values;
}

/**
 * Finds the deposit in the receipts of the logical chain.
 *
 * The worker serves the receipts of chain 32902, and the deposit is the event
 * with the topic of the deposit contract. The newest receipt that carries
 * one is the deposit to bridge.
 */
async function findDeposit(source, topic, expectedRecipient) {
  const head = await source.send("eth_blockNumber", []);
  const latest = Number(BigInt(head));
  for (let number = latest; number > Math.max(0, latest - 32); number -= 1) {
    const block = await source.send("eth_getBlockByNumber", [`0x${number.toString(16)}`, true]);
    if (!block || !Array.isArray(block.transactions)) continue;
    for (const transaction of block.transactions) {
      const receipt = await source.send("eth_getTransactionReceipt", [transaction.hash]);
      if (!receipt || !Array.isArray(receipt.logs)) continue;
      for (const [index, log] of receipt.logs.entries()) {
        if (log.topics?.[0] !== topic) continue;
        const data = Buffer.from(log.data.slice(2), "hex");
        const recipient = `0x${data.subarray(0, 20).toString("hex")}`;
        const amount = BigInt(`0x${data.subarray(20, 52).toString("hex")}`);
        return {
          blockNumber: Number(BigInt(receipt.blockNumber)),
          blockHash: receipt.blockHash,
          logIndex: index,
          recipient,
          amount,
          transactionHash: transaction.hash,
        };
      }
    }
  }
  throw new Error(`No deposit with the topic ${topic} in the last blocks of the logical chain.`);
}

async function signDigest(wallet, digest) {
  const signature = await wallet.signingKey.sign(digest);
  return signature.serialized;
}

async function main() {
  const values = readEnvironment();
  // The providers talk one request at a time, so that a plain endpoint that
  // does not know about batches still answers.
  const source = new ethers.JsonRpcProvider(values.BRIDGE_SOURCE_RPC, undefined, { batchMaxCount: 1 });
  const destination = new ethers.JsonRpcProvider(values.BRIDGE_DESTINATION_RPC, undefined, { batchMaxCount: 1 });
  const relayer = new ethers.Wallet(process.env.BRIDGE_RELAYER_PRIVATE_KEY, destination);
  const validators = values.BRIDGE_VALIDATOR_KEYS.split(",")
    .map((key) => key.trim())
    .filter((key) => key !== "")
    .map((key) => new ethers.Wallet(key));
  if (validators.length === 0) throw new Error("The committee has no keys.");

  const artifact = await artifacts.readArtifact("BcosBridge");
  const bridge = new ethers.Contract(values.BRIDGE_DESTINATION_ADDRESS, artifact.abi, relayer);
  const threshold = Number(await bridge.threshold());
  if (validators.length < threshold) {
    throw new Error(`The bridge needs ${threshold} signatures, the committee has ${validators.length}.`);
  }

  const deposit = await findDeposit(source, DEPOSIT_TOPIC, values.BRIDGE_RECIPIENT);
  console.log(`Deposit found in the logical chain: block ${deposit.blockNumber}, ${deposit.amount} to ${deposit.recipient}`);

  const message = {
    sourceChainId: BigInt(values.BRIDGE_SOURCE_CHAIN_ID),
    sourceBlockHash: deposit.blockHash,
    sourceLogIndex: deposit.logIndex,
    recipient: values.BRIDGE_RECIPIENT,
    token: values.BRIDGE_TOKEN,
    amount: BigInt(values.BRIDGE_AMOUNT),
    destinationNonce: BigInt(values.BRIDGE_DESTINATION_NONCE),
  };

  // 1. Anchor the block of the deposit on the settlement chain. A checkpoint
  // that is already final does not need a second anchor.
  let anchorBlock = 0;
  if (await bridge.isCheckpointFinal(message.sourceChainId, message.sourceBlockHash)) {
    console.log("The block of the deposit is already anchored and final.");
  } else {
    const domain = await bridge.MESSAGE_DOMAIN();
    const localChainId = await bridge.localChainId();
    const remoteChainId = await bridge.remoteChainId();
    const anchorDigest = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["bytes32", "uint64", "uint64", "uint64", "bytes32", "string"],
        [domain, localChainId, remoteChainId, message.sourceChainId, message.sourceBlockHash, "checkpoint"],
      ),
    );
    const anchorSignatures = [];
    for (const validator of validators.slice(0, threshold)) {
      anchorSignatures.push(await signDigest(validator, anchorDigest));
    }
    const anchorReceipt = await (await bridge.anchorCheckpoint(
      message.sourceChainId,
      message.sourceBlockHash,
      anchorSignatures,
    )).wait();
    anchorBlock = Number(anchorReceipt.blockNumber);
    console.log(`Anchored at block ${anchorBlock}: ${anchorReceipt.hash}`);
  }

  // 2. Wait until the anchor is buried under the required depth.
  const finality = Number(await bridge.finalityConfirmations());
  let current = await destination.getBlockNumber();
  while (current < anchorBlock + finality) {
    const missing = anchorBlock + finality - current;
    try {
      await destination.send("hardhat_mine", [`0x${missing.toString(16)}`]);
    } catch {
      // A public chain advances on its own.
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
    current = await destination.getBlockNumber();
  }
  console.log(`The anchor is ${finality} blocks deep.`);

  // 3. Release the value to the recipient.
  // The destination side has to hold the value before the release, otherwise
  // the transfer of the native asset has nothing to send.
  const liquidity = await destination.getBalance(values.BRIDGE_DESTINATION_ADDRESS);
  if (liquidity < message.amount) {
    const missing = message.amount - liquidity;
    const funding = await relayer.sendTransaction({
      to: values.BRIDGE_DESTINATION_ADDRESS,
      value: missing,
    });
    await funding.wait();
    console.log(`Funded the destination side with ${missing.toString()}`);
  }

  const digest = await bridge.digest(message);
  const releaseSignatures = [];
  for (const validator of validators.slice(0, threshold)) {
    releaseSignatures.push(await signDigest(validator, digest));
  }
  const releaseReceipt = await (await bridge.release(message, releaseSignatures)).wait();
  console.log(`Released: ${releaseReceipt.hash}`);

  console.log(JSON.stringify({
    sourceChainId: message.sourceChainId.toString(),
    destinationChainId: (await destination.getNetwork()).chainId.toString(),
    sourceBlockNumber: deposit.blockNumber,
    sourceBlockHash: deposit.blockHash,
    sourceLogIndex: deposit.logIndex,
    recipient: message.recipient,
    amount: message.amount.toString(),
    anchoredAtBlock: anchorBlock,
    finalityConfirmations: finality,
    threshold,
    anchorTransaction: anchorReceipt.hash,
    releaseTransaction: releaseReceipt.hash,
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

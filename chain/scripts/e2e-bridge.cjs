const { ethers, artifacts } = require("hardhat");

/**
 * End-to-end bridge check against a local chain.
 *
 *   1. a user deposits into the bridge on the settlement chain;
 *   2. the validators sign an anchor for the finalized source block;
 *   3. the anchor has to be buried under `finalityConfirmations` blocks here;
 *   4. the validators sign the release message and the funds are released.
 *
 * The bridge is a committee design: a threshold of validator signatures is
 * required for the anchor and for the release, only public keys live on chain,
 * the consumed message identity and the inbound nonce are recorded, and a
 * release is refused until the anchor is final here.
 *
 * The script also proves the refusals: too few signatures, a release before
 * finality, a replayed message, a wrong token and a wrong nonce.
 */

// The three hardhat development accounts act as the validator committee.
// These keys are public knowledge and are only usable on a local chain.
const VALIDATOR_KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
];
const THRESHOLD = 2;
const LOCAL_CHAIN_ID = 97;
const REMOTE_CHAIN_ID = 32902;
const FINALITY_CONFIRMATIONS = 15;
const RECIPIENT = `0x${"33".repeat(20)}`;
const REMOTE_TOKEN = `0x${"22".repeat(20)}`;

async function expectRevert(promise, expected, label) {
  const accepted = Array.isArray(expected) ? expected : [expected];
  try {
    await promise;
  } catch (error) {
    const message = error?.message ?? String(error);
    if (!accepted.some((candidate) => message.includes(candidate))) {
      throw new Error(`${label}: expected one of ${accepted.join(", ")}, got ${message}`);
    }
    return accepted[0];
  }
  throw new Error(`${label}: expected the call to revert with ${accepted.join(", ")}.`);
}

async function main() {
  const [user] = await ethers.getSigners();
  const validators = VALIDATOR_KEYS.map((key) => new ethers.Wallet(key));

  const token = await ethers.deployContract("MockToken");
  await token.waitForDeployment();
  const tokenAddress = await token.getAddress();

  const bridgeArtifact = await artifacts.readArtifact("BcosBridge");
  const factory = new ethers.ContractFactory(bridgeArtifact.abi, bridgeArtifact.bytecode, user);
  const bridge = await factory.deploy(
    validators.map((validator) => validator.address),
    THRESHOLD,
    LOCAL_CHAIN_ID,
    REMOTE_CHAIN_ID,
    tokenAddress,
    REMOTE_TOKEN,
    FINALITY_CONFIRMATIONS,
  );
  await bridge.waitForDeployment();
  const bridgeAddress = await bridge.getAddress();

  const amount = 1000n;
  await (await token.mint(user.address, amount)).wait();
  await (await token.approve(bridgeAddress, amount)).wait();
  const depositReceipt = await (await bridge.deposit(RECIPIENT, amount)).wait();
  const deposited = depositReceipt.logs
    .map((log) => {
      try {
        return bridge.interface.parseLog(log);
      } catch {
        return null;
      }
    })
    .find((parsed) => parsed?.name === "Deposited");
  if (deposited === undefined) {
    throw new Error("The deposit event was not emitted.");
  }
  const outboundNonce = deposited.args.nonce;

  // The destination side holds the liquidity for the incoming transfer.
  await (await token.mint(bridgeAddress, amount)).wait();

  const sourceBlockHash = ethers.keccak256(ethers.toUtf8Bytes("finalized source block"));
  const domain = await bridge.MESSAGE_DOMAIN();

  const anchorDigest = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "uint64", "uint64", "uint64", "bytes32", "string"],
      [domain, LOCAL_CHAIN_ID, REMOTE_CHAIN_ID, REMOTE_CHAIN_ID, sourceBlockHash, "checkpoint"],
    ),
  );

  const signAnchor = async (count) => {
    const signatures = [];
    for (let index = 0; index < count; index += 1) {
      const signature = await validators[index].signingKey.sign(anchorDigest);
      signatures.push(signature.serialized);
    }
    return signatures;
  };

  // An anchor without the threshold of signatures must be refused.
  await expectRevert(
    bridge.anchorCheckpoint(REMOTE_CHAIN_ID, sourceBlockHash, await signAnchor(1)),
    "InsufficientSignatures",
    "anchor with one signature",
  );

  await (await bridge.anchorCheckpoint(REMOTE_CHAIN_ID, sourceBlockHash, await signAnchor(THRESHOLD))).wait();
  const anchoredAt = await ethers.provider.getBlockNumber();

  const message = {
    sourceChainId: REMOTE_CHAIN_ID,
    sourceBlockHash,
    sourceLogIndex: 0,
    recipient: RECIPIENT,
    token: tokenAddress,
    amount,
    destinationNonce: 0n,
  };
  const digest = await bridge.digest(message);

  const signRelease = async (count) => {
    const signatures = [];
    for (let index = 0; index < count; index += 1) {
      const signature = await validators[index].signingKey.sign(digest);
      signatures.push(signature.serialized);
    }
    return signatures;
  };

  // A release before the anchor is final here must be refused.
  await expectRevert(
    bridge.release(message, await signRelease(THRESHOLD)),
    "CheckpointNotFinal",
    "release before finality",
  );

  // A message for another token must be refused.
  await expectRevert(
    bridge.release({ ...message, token: REMOTE_TOKEN }, await signRelease(THRESHOLD)),
    "InvalidToken",
    "release with a foreign token",
  );

  // A message with the wrong inbound nonce must be refused.
  await expectRevert(
    bridge.release({ ...message, destinationNonce: 7n }, await signRelease(THRESHOLD)),
    "InboundNonceMismatch",
    "release with a wrong nonce",
  );

  // Bury the anchor under the required depth.
  await ethers.provider.send("hardhat_mine", [`0x${FINALITY_CONFIRMATIONS.toString(16)}`]);

  // A release without the threshold of signatures must be refused. This check
  // only reaches the signature threshold once the anchor is final.
  await expectRevert(
    bridge.release(message, await signRelease(1)),
    "InsufficientSignatures",
    "release with one signature",
  );

  const releaseReceipt = await (await bridge.release(message, await signRelease(THRESHOLD))).wait();
  if (releaseReceipt.status !== 1) throw new Error("Release failed.");
  const recipientBalance = await token.balanceOf(RECIPIENT);
  if (recipientBalance !== amount) {
    throw new Error(`Recipient balance is ${recipientBalance}, expected ${amount}.`);
  }

  // The same message must not be released twice. The nonce check fires first
  // because the inbound nonce moved on, which is just as final.
  await expectRevert(
    bridge.release(message, await signRelease(THRESHOLD)),
    ["MessageAlreadyConsumed", "InboundNonceMismatch"],
    "replayed release",
  );

  console.log(JSON.stringify({
    bridge: bridgeAddress,
    token: tokenAddress,
    validators: validators.map((validator) => validator.address),
    threshold: THRESHOLD,
    localChainId: LOCAL_CHAIN_ID,
    remoteChainId: REMOTE_CHAIN_ID,
    finalityConfirmations: FINALITY_CONFIRMATIONS,
    sourceBlockHash,
    outboundNonce: outboundNonce.toString(),
    anchoredAtBlock: anchoredAt,
    released: amount.toString(),
    recipientBalance: recipientBalance.toString(),
    refusals: [
      "anchor with one signature",
      "release before finality",
      "release with one signature",
      "release with a foreign token",
      "release with a wrong nonce",
      "replayed release",
    ],
    transactionHash: releaseReceipt.hash,
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

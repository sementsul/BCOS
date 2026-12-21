const { expect } = require("chai");
const { ethers } = require("hardhat");

/**
 * Bridge tests use a three-validator set with a two-of-three threshold.
 *
 * The secret seeds live only in the test/relayer; the contract only ever sees
 * the public keys.
 */
const VALIDATOR_KEYS = [
  "0x4f3edf983ac636a65a842ce7c78d9aa706d3b113bce9c46f30d7d21715b23b1d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];
const VALIDATOR_ADDRESSES = VALIDATOR_KEYS.map((key) => new ethers.Wallet(key).address);
const OUTSIDER_KEY = "0x0123456789012345678901234567890123456789012345678901234567890123";

// The bridge names the chain it is deployed on, so the tests use the chain
// they run on.
async function localChainId() {
  return (await ethers.provider.getNetwork()).chainId;
}
const BASE_CHAIN_ID = 8453;
const RECIPIENT = "0x3333333333333333333333333333333333333333";
const FINALITY_CONFIRMATIONS = 5;
const OWNER = "0x9999999999999999999999999999999999999999";

async function deployToken() {
  const token = await ethers.deployContract("MockToken");
  await token.waitForDeployment();
  return token;
}

async function deployBridge(token, overrides = {}) {
  const factory = await ethers.getContractFactory("BcosBridge");
  const bridge = await factory.deploy(
    overrides.owner ?? (await ethers.getSigners())[0].address,
    overrides.validators ?? VALIDATOR_ADDRESSES,
    overrides.threshold ?? 2,
    overrides.localChainId ?? await localChainId(),
    overrides.remoteChainId ?? BASE_CHAIN_ID,
    overrides.localToken ?? (await token.getAddress()),
    overrides.remoteToken ?? "0x2222222222222222222222222222222222222222",
    overrides.finalityConfirmations ?? FINALITY_CONFIRMATIONS,
  );
  await bridge.waitForDeployment();
  return bridge;
}

async function signWith(key, digest) {
  const signature = await new ethers.Wallet(key).signingKey.sign(digest);
  return signature.serialized;
}

async function signThreshold(bridge, digest, count = 2, keys = VALIDATOR_KEYS) {
  const signatures = [];
  for (let index = 0; index < count; index += 1) {
    signatures.push(await signWith(keys[index], digest));
  }
  return signatures;
}

async function anchorCheckpoint(bridge, sourceChainId, sourceBlockHash, count = 2) {
  const anchorDigest = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "uint64", "uint64", "uint64", "bytes32", "string"],
      [
        await bridge.MESSAGE_DOMAIN(),
        await localChainId(),
        BASE_CHAIN_ID,
        sourceChainId,
        sourceBlockHash,
        "checkpoint",
      ],
    ),
  );
  return bridge.anchorCheckpoint(
    sourceChainId,
    sourceBlockHash,
    await signThreshold(bridge, anchorDigest, count),
  );
}

function messageStruct(tokenAddress, overrides = {}) {
  return {
    sourceChainId: BASE_CHAIN_ID,
    sourceBlockHash: ethers.keccak256(ethers.toUtf8Bytes("finalized base block")),
    sourceLogIndex: 7,
    recipient: RECIPIENT,
    token: tokenAddress,
    amount: 1000n,
    destinationNonce: 0n,
    ...overrides,
  };
}

describe("BcosBridge", function () {
  it("rejects an invalid deployment", async function () {
    const factory = await ethers.getContractFactory("BcosBridge");
    const token = await deployToken();
    await expect(
      factory.deploy(OWNER, [], 1, await localChainId(), BASE_CHAIN_ID, await token.getAddress(), RECIPIENT, 1),
    ).to.be.revertedWithCustomError(factory, "InvalidValidator");
    await expect(
      factory.deploy(OWNER, VALIDATOR_ADDRESSES, 0, await localChainId(), BASE_CHAIN_ID, RECIPIENT, RECIPIENT, 1),
    ).to.be.revertedWithCustomError(factory, "InvalidThreshold");
    await expect(
      factory.deploy(OWNER, VALIDATOR_ADDRESSES, 4, await localChainId(), BASE_CHAIN_ID, RECIPIENT, RECIPIENT, 1),
    ).to.be.revertedWithCustomError(factory, "InvalidThreshold");
    await expect(
      factory.deploy(OWNER, VALIDATOR_ADDRESSES, 1, await localChainId(), await localChainId(), RECIPIENT, RECIPIENT, 1),
    ).to.be.revertedWithCustomError(factory, "InvalidChainPair");
  });

  it("hands the ownership over in two steps and only to the owner", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    const [deployer, other] = await ethers.getSigners();

    expect(await bridge.owner()).to.equal(deployer.address);
    await expect(bridge.connect(other).transferOwnership(other.address)).to.be.revertedWithCustomError(
      bridge,
      "NotOwner",
    );

    await expect(bridge.transferOwnership(other.address))
      .to.emit(bridge, "OwnershipTransferStarted")
      .withArgs(deployer.address, other.address);
    expect(await bridge.pendingOwner()).to.equal(other.address);
    expect(await bridge.owner()).to.equal(deployer.address);

    await expect(bridge.connect(other).acceptOwnership())
      .to.emit(bridge, "OwnershipTransferred")
      .withArgs(deployer.address, other.address);
    expect(await bridge.owner()).to.equal(other.address);
    expect(await bridge.pendingOwner()).to.equal(ethers.ZeroAddress);
  });

  it("rotates the committee only through the owner and forgets the old validators", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    const [, other] = await ethers.getSigners();
    const replacement = "0x8888888888888888888888888888888888888888";

    await expect(bridge.connect(other).setValidators([replacement], 1)).to.be.revertedWithCustomError(
      bridge,
      "NotOwner",
    );

    await expect(bridge.setValidators([replacement], 1))
           .to.emit(bridge, "ValidatorsUpdated")
           .withArgs([replacement], 1);
    expect(await bridge.threshold()).to.equal(1n);
    expect(await bridge.validatorsCount()).to.equal(1n);
    expect(await bridge.isValidator(replacement)).to.equal(true);
    expect(await bridge.isValidator(VALIDATOR_ADDRESSES[0])).to.equal(false);
  });

  it("rejects a duplicate validator in a rotated committee", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    await expect(
      bridge.setValidators([VALIDATOR_ADDRESSES[0], VALIDATOR_ADDRESSES[0]], 1),
    ).to.be.revertedWithCustomError(bridge, "DuplicateValidator");
  });

  it("bridges the native asset when the local token is the zero address", async function () {
    const factory = await ethers.getContractFactory("BcosBridge");
    const bridge = await factory.deploy(
      OWNER,
      VALIDATOR_ADDRESSES,
      2,
      await localChainId(),
      BASE_CHAIN_ID,
      ethers.ZeroAddress,
      ethers.ZeroAddress,
      1,
    );
    await bridge.waitForDeployment();

    const [user] = await ethers.getSigners();
    const amount = 500n;
    await expect(bridge.connect(user).deposit(RECIPIENT, amount, { value: amount })).to.emit(
      bridge,
      "Deposited",
    );
    expect(await ethers.provider.getBalance(bridge.getAddress())).to.equal(amount);

    // The destination side holds the liquidity.
    await user.sendTransaction({ to: bridge.getAddress(), value: amount });

    const block = await ethers.provider.getBlock("latest");
    const sourceBlockHash = ethers.keccak256(ethers.toUtf8Bytes("native source block"));
    await (await anchorCheckpoint(bridge, BASE_CHAIN_ID, sourceBlockHash)).wait();
    const digest = await bridge.digest({
      sourceChainId: BASE_CHAIN_ID,
      sourceBlockHash,
      sourceLogIndex: 0,
      recipient: RECIPIENT,
      token: ethers.ZeroAddress,
      amount,
      destinationNonce: 0n,
    });
    const signatures = await signThreshold(bridge, digest, 2);
    const before = await ethers.provider.getBalance(RECIPIENT);
    await expect(bridge.release({
      sourceChainId: BASE_CHAIN_ID,
      sourceBlockHash: ethers.keccak256(ethers.toUtf8Bytes("native source block")),
      sourceLogIndex: 0,
      recipient: RECIPIENT,
      token: ethers.ZeroAddress,
      amount,
      destinationNonce: 0n,
    }, signatures)).to.emit(bridge, "Released");
    expect((await ethers.provider.getBalance(RECIPIENT)) - before).to.equal(amount);
    expect(block).to.not.equal(undefined);
  });

  it("refuses to live on a chain that is not the one it names", async function () {
    const factory = await ethers.getContractFactory("BcosBridge");
    const network = await ethers.provider.getNetwork();
    await expect(
      factory.deploy(
        OWNER,
        VALIDATOR_ADDRESSES,
        1,
        network.chainId + 1n,
        BASE_CHAIN_ID,
        RECIPIENT,
        RECIPIENT,
        1,
      ),
    ).to.be.revertedWithCustomError(factory, "InvalidChainPair");
  });

  it("rejects a duplicate validator", async function () {
    const factory = await ethers.getContractFactory("BcosBridge");
    await expect(
      factory.deploy(
        OWNER,
        [VALIDATOR_ADDRESSES[0], VALIDATOR_ADDRESSES[0]],
        1,
        await localChainId(),
        BASE_CHAIN_ID,
        RECIPIENT,
        RECIPIENT,
        1,
      ),
    ).to.be.revertedWithCustomError(factory, "DuplicateValidator");
  });

  it("exposes the chain pair, validator set and threshold", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    expect(await bridge.localChainId()).to.equal(BigInt(await localChainId()));
    expect(await bridge.remoteChainId()).to.equal(BigInt(BASE_CHAIN_ID));
    expect(await bridge.threshold()).to.equal(2n);
    expect(await bridge.validatorsCount()).to.equal(3n);
    expect(await bridge.finalityConfirmations()).to.equal(BigInt(FINALITY_CONFIRMATIONS));
    for (const validator of VALIDATOR_ADDRESSES) {
      expect(await bridge.isValidator(validator)).to.equal(true);
    }
  });

  it("locks a deposit and emits the outbound nonce", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    const [user] = await ethers.getSigners();
    const amount = 500n;
    await token.mint(user.address, amount);
    await token.connect(user).approve(await bridge.getAddress(), amount);

    await expect(bridge.connect(user).deposit(RECIPIENT, amount))
      .to.emit(bridge, "Deposited")
      .withArgs(BigInt(await localChainId()), 0n, RECIPIENT, await bridge.remoteToken(), amount, ethers.ZeroHash, 0);
    expect(await token.balanceOf(await bridge.getAddress())).to.equal(amount);
    expect(await bridge.outboundNonce()).to.equal(1n);
  });

  it("refuses to anchor a checkpoint without enough validator signatures", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    const blockHash = ethers.keccak256(ethers.toUtf8Bytes("base block"));
    await expect(anchorCheckpoint(bridge, BASE_CHAIN_ID, blockHash, 1))
      .to.be.revertedWithCustomError(bridge, "InsufficientSignatures");
  });

  it("refuses to anchor a checkpoint signed by an outsider", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    const blockHash = ethers.keccak256(ethers.toUtf8Bytes("base block"));
    const anchorDigest = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["bytes32", "uint64", "uint64", "uint64", "bytes32", "string"],
        [await bridge.MESSAGE_DOMAIN(), await localChainId(), BASE_CHAIN_ID, BASE_CHAIN_ID, blockHash, "checkpoint"],
      ),
    );
    await expect(
      bridge.anchorCheckpoint(BASE_CHAIN_ID, blockHash, [
        await signWith(OUTSIDER_KEY, anchorDigest),
        await signWith(VALIDATOR_KEYS[0], anchorDigest),
      ]),
    ).to.be.revertedWithCustomError(bridge, "InvalidSignature");
  });

  it("refuses to release a message whose checkpoint was never anchored", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    const message = messageStruct(await token.getAddress());
    const signatures = await signThreshold(bridge, await bridge.digest(message));
    await expect(bridge.release(message, signatures))
      .to.be.revertedWithCustomError(bridge, "CheckpointMissing");
  });

  it("refuses to release before the anchor is buried under the finality depth", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    const message = messageStruct(await token.getAddress());
    await (await anchorCheckpoint(bridge, message.sourceChainId, message.sourceBlockHash)).wait();
    const signatures = await signThreshold(bridge, await bridge.digest(message));
    await expect(bridge.release(message, signatures))
      .to.be.revertedWithCustomError(bridge, "CheckpointNotFinal");

    for (let index = 0; index < FINALITY_CONFIRMATIONS; index += 1) {
      await ethers.provider.send("evm_mine", []);
    }
    expect(await bridge.isCheckpointFinal(message.sourceChainId, message.sourceBlockHash)).to.equal(true);
  });

  it("releases a finalized message once and refuses the replay", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    await token.mint(await bridge.getAddress(), 1000n);
    const message = messageStruct(await token.getAddress());
    await (await anchorCheckpoint(bridge, message.sourceChainId, message.sourceBlockHash)).wait();
    for (let index = 0; index < FINALITY_CONFIRMATIONS; index += 1) {
      await ethers.provider.send("evm_mine", []);
    }

    const signatures = await signThreshold(bridge, await bridge.digest(message));
    await expect(bridge.release(message, signatures))
      .to.emit(bridge, "Released")
      .withArgs(
        BigInt(BASE_CHAIN_ID),
        0n,
        RECIPIENT,
        await token.getAddress(),
        1000n,
        message.sourceBlockHash,
        message.sourceLogIndex,
      );
    expect(await token.balanceOf(RECIPIENT)).to.equal(1000n);
    expect(await bridge.consumedMessages(await bridge.messageId(message))).to.equal(true);

    await expect(bridge.release(message, signatures))
      .to.be.revertedWithCustomError(bridge, "InboundNonceMismatch");
  });

  it("rejects a release signed by an outsider or tampered with", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    const message = messageStruct(await token.getAddress());
    await (await anchorCheckpoint(bridge, message.sourceChainId, message.sourceBlockHash)).wait();
    for (let index = 0; index < FINALITY_CONFIRMATIONS; index += 1) {
      await ethers.provider.send("evm_mine", []);
    }

    const outsider = [
      await signWith(OUTSIDER_KEY, await bridge.digest(message)),
      await signWith(VALIDATOR_KEYS[0], await bridge.digest(message)),
    ];
    await expect(bridge.release(message, outsider))
      .to.be.revertedWithCustomError(bridge, "InvalidSignature");

    const oneSignature = await signThreshold(bridge, await bridge.digest(message), 1);
    await expect(bridge.release(message, oneSignature))
      .to.be.revertedWithCustomError(bridge, "InsufficientSignatures");

    const valid = await signThreshold(bridge, await bridge.digest(message));
    const tampered = { ...message, amount: 2000n };
    await expect(bridge.release(tampered, valid))
      .to.be.revertedWithCustomError(bridge, "InvalidSignature");
  });

  it("rejects a duplicate validator signature inside one release", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    const message = messageStruct(await token.getAddress());
    await (await anchorCheckpoint(bridge, message.sourceChainId, message.sourceBlockHash)).wait();
    for (let index = 0; index < FINALITY_CONFIRMATIONS; index += 1) {
      await ethers.provider.send("evm_mine", []);
    }
    const single = await signWith(VALIDATOR_KEYS[0], await bridge.digest(message));
    await expect(bridge.release(message, [single, single]))
      .to.be.revertedWithCustomError(bridge, "InvalidSignature");
  });

  it("requires the inbound nonce to arrive in order and the token to match", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    const wrongNonce = messageStruct(await token.getAddress(), { destinationNonce: 5n });
    await expect(
      bridge.release(wrongNonce, await signThreshold(bridge, await bridge.digest(wrongNonce))),
    ).to.be.revertedWithCustomError(bridge, "InboundNonceMismatch");

    const wrongToken = messageStruct("0x4444444444444444444444444444444444444444");
    await expect(
      bridge.release(wrongToken, await signThreshold(bridge, await bridge.digest(wrongToken))),
    ).to.be.revertedWithCustomError(bridge, "InvalidToken");
  });

  it("rejects a zero amount and a zero recipient", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    const zeroAmount = messageStruct(await token.getAddress(), { amount: 0n });
    await expect(
      bridge.release(zeroAmount, await signThreshold(bridge, await bridge.digest(zeroAmount))),
    ).to.be.revertedWithCustomError(bridge, "InvalidAmount");
    const zeroRecipient = messageStruct(await token.getAddress(), { recipient: ethers.ZeroAddress });
    await expect(
      bridge.release(zeroRecipient, await signThreshold(bridge, await bridge.digest(zeroRecipient))),
    ).to.be.revertedWithCustomError(bridge, "InvalidRecipient");
  });

  it("produces a stable message id and a chain-bound digest", async function () {
    const token = await deployToken();
    const bridge = await deployBridge(token);
    const message = messageStruct(await token.getAddress());
    expect(await bridge.digest(message)).to.not.equal(
      await bridge.digest(messageStruct(await token.getAddress(), { amount: 1n })),
    );
    expect(await bridge.messageId(message)).to.equal(await bridge.messageId(message));
  });
});

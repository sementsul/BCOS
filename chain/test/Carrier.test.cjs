const { expect } = require("chai");
const { ethers } = require("hardhat");

/**
 * Cross-checks the Node carrier encoder against the ethers ABI encoder.
 *
 * The Worker derives state from `DosTransaction` events whose logical hash is
 * `keccak256(envelope)`, so the carrier wire format has to match the Solidity
 * ABI exactly. This test pins that agreement.
 */
describe("carrier wire format", function () {
  let carrier;

  before(async function () {
    // `bcos-rpc-node` is an ESM package, so it is loaded dynamically here.
    carrier = await import("bcos-rpc-node");
  });

  it("matches the ethers selector and calldata for submitTransaction(bytes)", function () {
    const inboxInterface = new ethers.Interface([
      "function submitTransaction(bytes envelope) returns (bytes32)",
    ]);
    const envelope = ethers.toUtf8Bytes("signed logical transaction envelope");

    expect(carrier.submitTransactionSelector()).to.equal(
      inboxInterface.getFunction("submitTransaction").selector,
    );

    const expected = inboxInterface.encodeFunctionData("submitTransaction", [envelope]);
    const actual = ethers.hexlify(carrier.encodeSubmitTransactionCalldata(envelope));
    expect(actual).to.equal(expected);
  });

  it("produces the same logical transaction hash as the Solidity event", async function () {
    const [sender] = await ethers.getSigners();
    const inbox = await ethers.deployContract("DosInbox");
    await inbox.waitForDeployment();
    const envelope = ethers.toUtf8Bytes("signed logical transaction envelope");

    await expect(inbox.submitTransaction(envelope))
      .to.emit(inbox, "DosTransaction")
      .withArgs(ethers.keccak256(envelope), sender.address, envelope);

    expect(carrier.logicalTransactionHash(envelope)).to.equal(ethers.keccak256(envelope));
  });
});

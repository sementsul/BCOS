const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("DosInbox", function () {
  async function deployInbox() {
    const inbox = await ethers.deployContract("DosInbox");
    await inbox.waitForDeployment();
    return inbox;
  }

  it("publishes bounded artifact chunks with a content digest", async function () {
    const inbox = await deployInbox();
    const artifact = ethers.toUtf8Bytes("DOS boot image chunk");
    const artifactHash = ethers.keccak256(ethers.toUtf8Bytes("complete DOS artifact"));
    const artifactId = ethers.keccak256(ethers.toUtf8Bytes("msdos-4.0-boot"));

    await expect(inbox.publishArtifact(artifactId, artifactHash, 0, 1, artifact))
      .to.emit(inbox, "ArtifactChunk")
      .withArgs(artifactId, artifactHash, 0, 1, artifact);
  });

  it("rejects malformed or oversized artifact chunks", async function () {
    const inbox = await deployInbox();
    const nonzero = ethers.keccak256(ethers.toUtf8Bytes("id"));
    const digest = ethers.keccak256(ethers.toUtf8Bytes("artifact"));
    const oneByte = "0x01";
    const maxChunkSize = Number(await inbox.MAX_CHUNK_BYTES());

    await expect(inbox.publishArtifact(ethers.ZeroHash, digest, 0, 1, oneByte))
      .to.be.revertedWithCustomError(inbox, "EmptyValue");
    await expect(inbox.publishArtifact(nonzero, digest, 1, 1, oneByte))
      .to.be.revertedWithCustomError(inbox, "InvalidChunk");
    await expect(inbox.publishArtifact(nonzero, digest, 0, 1, "0x"))
      .to.be.revertedWithCustomError(inbox, "InvalidChunk");
    await expect(inbox.publishArtifact(
      nonzero,
      digest,
      0,
      1,
      `0x${"11".repeat(maxChunkSize + 1)}`,
    )).to.be.revertedWithCustomError(inbox, "InvalidChunk");
  });

  it("emits the logical transaction hash and carrier sender", async function () {
    const [sender] = await ethers.getSigners();
    const inbox = await deployInbox();
    const envelope = ethers.toUtf8Bytes("signed logical transaction envelope");
    const logicalHash = ethers.keccak256(envelope);

    await expect(inbox.submitTransaction(envelope))
      .to.emit(inbox, "DosTransaction")
      .withArgs(logicalHash, sender.address, envelope);
    await expect(inbox.submitTransaction("0x"))
      .to.be.revertedWithCustomError(inbox, "EmptyValue");
  });

  it("anchors snapshots to a canonical recent BSC block hash", async function () {
    const inbox = await deployInbox();
    await ethers.provider.send("evm_mine", []);
    const checkpoint = await ethers.provider.getBlock("latest");
    if (checkpoint === null) throw new Error("Expected a mined checkpoint block.");
    await ethers.provider.send("evm_mine", []);

    const snapshotHash = ethers.keccak256(ethers.toUtf8Bytes("compressed state snapshot"));
    const uri = "ipfs://bafyexample";

    await expect(inbox.anchorSnapshot(
      snapshotHash,
      checkpoint.number,
      checkpoint.hash,
      1,
      1,
      uri,
    ))
      .to.emit(inbox, "StateSnapshotAnchored")
      .withArgs(snapshotHash, checkpoint.number, checkpoint.hash, 1, 1, uri);

    await expect(inbox.anchorSnapshot(
      snapshotHash,
      checkpoint.number,
      ethers.ZeroHash,
      1,
      1,
      uri,
    )).to.be.revertedWithCustomError(inbox, "InvalidCheckpoint");
  });
});

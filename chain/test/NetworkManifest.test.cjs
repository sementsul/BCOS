const assert = require("node:assert/strict");
const { expect } = require("chai");
const { ethers } = require("hardhat");

const ARTIFACT_A = `0x${"a".repeat(64)}`;
const ARTIFACT_B = `0x${"b".repeat(64)}`;
const HASH_A = `0x${"c".repeat(64)}`;
const HASH_B = `0x${"d".repeat(64)}`;
const SCHEMA = `0x${"e".repeat(64)}`;
const DOS_IMAGE = `0x${"f".repeat(64)}`;
const LICENSE = "MIT License Copyright (c) IBM and Microsoft Corporation.";

function artifact(id, hash, chunks = 1, size = 1024) {
  return { artifactId: id, artifactHash: hash, chunkCount: chunks, sizeBytes: size };
}

async function deployManifest() {
  const [publisher] = await ethers.getSigners();
  const manifest = await ethers.deployContract("NetworkManifest", [publisher.address]);
  await manifest.waitForDeployment();
  return { manifest, publisher };
}

describe("NetworkManifest", function () {
  it("publishes a versioned manifest and reads it back", async function () {
    const { manifest } = await deployManifest();
    await expect(
      manifest.publishManifest(1, SCHEMA, 7, DOS_IMAGE, LICENSE, [
        artifact(ARTIFACT_A, HASH_A, 3, 2048),
        artifact(ARTIFACT_B, HASH_B, 1, 512),
      ]),
    ).to.emit(manifest, "ManifestPublished");

    const stored = await manifest.getManifest(1);
    assert.equal(stored.version, 1n);
    assert.equal(stored.stateSchema, SCHEMA);
    assert.equal(stored.vmVersion, 7n);
    assert.equal(stored.dosImageCommitment, DOS_IMAGE);
    assert.equal(stored.superseded, false);
    assert.equal(stored.licenseNotice, LICENSE);
    assert.equal(await manifest.latestVersion(), 1n);

    const artifacts = await manifest.getArtifacts(1);
    assert.equal(artifacts.length, 2);
    assert.equal(artifacts[0].artifactId, ARTIFACT_A);
    assert.equal(artifacts[1].chunkCount, 1n);
    assert.equal(await manifest.hasArtifact(1, ARTIFACT_A), true);
    assert.equal(await manifest.hasArtifact(1, HASH_B), false);
  });

  it("records the license notice on chain so every copy carries it", async function () {
    const { manifest } = await deployManifest();
    await expect(
      manifest.publishManifest(1, SCHEMA, 7, DOS_IMAGE, LICENSE, [artifact(ARTIFACT_A, HASH_A)]),
    ).to.emit(manifest, "ManifestLicenseNotice").withArgs(1n, LICENSE);
    assert.equal((await manifest.getManifest(1)).licenseNotice, LICENSE);
  });

  it("rejects a non-publisher", async function () {
    const { manifest } = await deployManifest();
    const [, other] = await ethers.getSigners();
    await expect(
      manifest.connect(other).publishManifest(1, SCHEMA, 7, DOS_IMAGE, LICENSE, [artifact(ARTIFACT_A, HASH_A)]),
    ).to.be.revertedWithCustomError(manifest, "NotPublisher");
  });

  it("rejects empty values, an empty list and a zero chunk count", async function () {
    const { manifest } = await deployManifest();
    await expect(
      manifest.publishManifest(0, SCHEMA, 7, DOS_IMAGE, LICENSE, [artifact(ARTIFACT_A, HASH_A)]),
    ).to.be.revertedWithCustomError(manifest, "EmptyValue");
    await expect(
      manifest.publishManifest(1, ethers.ZeroHash, 7, DOS_IMAGE, LICENSE, [artifact(ARTIFACT_A, HASH_A)]),
    ).to.be.revertedWithCustomError(manifest, "EmptyValue");
    await expect(
      manifest.publishManifest(1, SCHEMA, 7, DOS_IMAGE, LICENSE, []),
    ).to.be.revertedWithCustomError(manifest, "TooManyArtifacts");
    await expect(
      manifest.publishManifest(1, SCHEMA, 7, DOS_IMAGE, LICENSE, [artifact(ARTIFACT_A, HASH_A, 0)]),
    ).to.be.revertedWithCustomError(manifest, "EmptyValue");
  });

  it("supersedes the previous version and keeps the history readable", async function () {
    const { manifest } = await deployManifest();
    await manifest.publishManifest(1, SCHEMA, 7, DOS_IMAGE, LICENSE, [artifact(ARTIFACT_A, HASH_A)]);
    await expect(
      manifest.publishManifest(2, SCHEMA, 8, DOS_IMAGE, LICENSE, [artifact(ARTIFACT_B, HASH_B)]),
    ).to.emit(manifest, "ManifestSuperseded").withArgs(1n, 2n);

    assert.equal(await manifest.latestVersion(), 2n);
    assert.equal((await manifest.getManifest(1)).superseded, true);
    assert.equal((await manifest.getManifest(2)).superseded, false);
    assert.equal((await manifest.getArtifacts(1)).length, 1);
    assert.equal((await manifest.getArtifacts(2))[0].artifactId, ARTIFACT_B);
  });

  it("rejects a republished or out-of-order version", async function () {
    const { manifest } = await deployManifest();
    await manifest.publishManifest(2, SCHEMA, 7, DOS_IMAGE, LICENSE, [artifact(ARTIFACT_A, HASH_A)]);
    await expect(
      manifest.publishManifest(2, SCHEMA, 7, DOS_IMAGE, LICENSE, [artifact(ARTIFACT_A, HASH_A)]),
    ).to.be.revertedWithCustomError(manifest, "VersionAlreadyPublished");
    await expect(
      manifest.publishManifest(1, SCHEMA, 7, DOS_IMAGE, LICENSE, [artifact(ARTIFACT_A, HASH_A)]),
    ).to.be.revertedWithCustomError(manifest, "VersionAlreadyPublished");
  });

  it("rejects an unknown version", async function () {
    const { manifest } = await deployManifest();
    await expect(manifest.getManifest(9)).to.be.revertedWithCustomError(manifest, "UnknownVersion");
    await expect(manifest.getArtifacts(9)).to.be.revertedWithCustomError(manifest, "UnknownVersion");
  });

  it("allows the publisher to be rotated in two steps", async function () {
    const { manifest, publisher } = await deployManifest();
    const [, other] = await ethers.getSigners();
    await expect(manifest.setPublisher(other.address))
      .to.emit(manifest, "PublisherChangeStarted")
      .withArgs(publisher.address, other.address);
    assert.equal(await manifest.publisher(), publisher.address);
    assert.equal(await manifest.pendingPublisher(), other.address);

    await expect(manifest.connect(other).acceptPublisher())
      .to.emit(manifest, "PublisherChanged")
      .withArgs(publisher.address, other.address);
    assert.equal(await manifest.publisher(), other.address);
    assert.equal(await manifest.pendingPublisher(), ethers.ZeroAddress);
    await expect(
      manifest.connect(other).publishManifest(1, SCHEMA, 7, DOS_IMAGE, LICENSE, [artifact(ARTIFACT_A, HASH_A)]),
    ).to.emit(manifest, "ManifestPublished");
  });
});

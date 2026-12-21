const { ethers, network } = require("hardhat");
const { withRetry } = require("./rpc-retry.cjs");

/**
 * Reads the published manifest back from the chain and checks that the
 * published state matches what was published.
 *
 * The manifest keeps its records private, so the chain events are the
 * authoritative view of what a node would discover. The artifact chunk count
 * is read from the contract state rather than from the event log, because the
 * public endpoints rate limit wide log queries.
 */
async function main() {
  const manifestAddress = process.env.DOS_MANIFEST_ADDRESS;
  const inboxAddress = process.env.DOS_INBOX_ADDRESS;
  const expectedCommitment = process.env.DOS_IMAGE_COMMITMENT;
  const expectedArtifactHash = process.env.DOS_ARTIFACT_HASH;
  const expectedChunkCount = Number(process.env.DOS_ARTIFACT_CHUNK_COUNT ?? "0");
  const expectedNoticeLength = Number(process.env.DOS_LICENSE_NOTICE_LENGTH ?? "0");

  if (!manifestAddress || !inboxAddress) {
    throw new Error("Set DOS_MANIFEST_ADDRESS and DOS_INBOX_ADDRESS.");
  }

  const manifest = await ethers.getContractAt("NetworkManifest", manifestAddress);
  const inbox = await ethers.getContractAt("DosInbox", inboxAddress);

  const latestVersion = await manifest.latestVersion();

  // The manifest is read through the contract getters, so that the check
  // does not depend on a log query that the public endpoints rate limit.
  const published = await withRetry(() => manifest.manifestOf(latestVersion), {
    label: "manifest record",
  });
  const notice = await withRetry(() => manifest.licenseNoticeOf(latestVersion), {
    label: "licence notice",
  });
  const artifactsOnChain = await withRetry(() => manifest.artifactsFor(latestVersion), {
    label: "artifact list",
  });

  const artifactName = process.env.DOS_ARTIFACT_NAME ?? "msdos4";
  const artifactVersion = process.env.DOS_ARTIFACT_VERSION ?? "4.0.0";
  const artifactId = ethers.keccak256(
    ethers.toUtf8Bytes(`${artifactName}@${artifactVersion}`),
  );
  const onChainChunks = Number(
    await withRetry(() => inbox.publishedChunks(artifactId), { label: "published chunk count" }),
  );

  // The chunk indices have to be contiguous, so every index is checked.
  const flags = await Promise.all(
    Array.from({ length: onChainChunks }, (_, index) => inbox.chunkPublished(artifactId, index)),
  );
  const missing = flags.findIndex((flag) => !flag);

  const report = {
    network: network.name,
    manifestAddress,
    inboxAddress,
    latestVersion: latestVersion.toString(),
    hasManifest: await manifest.hasManifest(),
    publisher: await manifest.publisher(),
    stateSchema: published.stateSchema,
    vmVersion: published.vmVersion.toString(),
    dosImageCommitment: published.dosImageCommitment,
    publishedAtBlock: published.publishedAtBlock.toString(),
    publishedArtifactCount: String(artifactsOnChain.length),
    licenseNoticeBytes: Buffer.byteLength(notice, "utf8"),
    licenseNoticeHead: notice.slice(0, 60),
    maxManifestBytes: (await manifest.MAX_MANIFEST_BYTES()).toString(),
    artifactId,
    publishedChunks: onChainChunks,
    firstMissingChunkIndex: missing,
    manifestArtifacts: artifactsOnChain.map((artifact) => ({
      artifactId: artifact.artifactId,
      artifactHash: artifact.artifactHash,
      chunkCount: artifact.chunkCount.toString(),
      sizeBytes: artifact.sizeBytes.toString(),
    })),
  };

  const problems = [];
  if (expectedArtifactHash && artifactsOnChain.length > 0 &&
      artifactsOnChain[0].artifactHash.toLowerCase() !== expectedArtifactHash.toLowerCase()) {
    problems.push("The manifest holds a different artifact hash.");
  }
  if (artifactsOnChain.length === 0) {
    problems.push("The manifest lists no artifacts.");
  }
  if (expectedCommitment && published.dosImageCommitment.toLowerCase() !== expectedCommitment.toLowerCase()) {
    problems.push("The published image commitment does not match the image.");
  }
  if (expectedChunkCount > 0 && onChainChunks !== expectedChunkCount) {
    problems.push(`The chain holds ${onChainChunks} chunks, expected ${expectedChunkCount}.`);
  }
  if (onChainChunks > 0 && missing !== -1) {
    problems.push(`Chunk index ${missing} is missing, the chunks are not contiguous.`);
  }
  if (expectedNoticeLength > 0 && Buffer.byteLength(notice, "utf8") !== expectedNoticeLength) {
    problems.push("The published license notice has an unexpected length.");
  }
  if (!/MIT/i.test(notice)) {
    problems.push("The published license notice does not mention the MIT license.");
  }
  if (published.artifactCount === 0n) {
    problems.push("The manifest lists no artifacts.");
  }

  report.problems = problems;
  console.log(JSON.stringify(report, null, 2));
  if (problems.length > 0) {
    throw new Error(`On-chain verification failed: ${problems.join("; ")}`);
  }
  console.log("On-chain verification passed.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

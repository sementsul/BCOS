const { ethers, network } = require("hardhat");

/**
 * Reads the published manifest back from the chain events and checks that the
 * published state matches what was published.
 *
 * The manifest keeps its records private, so the chain events are the
 * authoritative view of what a node would discover.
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
  const publishedEvents = await manifest.queryFilter(
    manifest.filters.ManifestPublished(latestVersion),
  );
  if (publishedEvents.length === 0) {
    throw new Error(`No ManifestPublished event for version ${latestVersion}.`);
  }
  const published = publishedEvents[publishedEvents.length - 1].args;

  const noticeEvents = await manifest.queryFilter(
    manifest.filters.ManifestLicenseNotice(latestVersion),
  );
  if (noticeEvents.length === 0) {
    throw new Error(`No ManifestLicenseNotice event for version ${latestVersion}.`);
  }
  const notice = noticeEvents[noticeEvents.length - 1].args.licenseNotice;

  const chunkFilter = inbox.filters.ArtifactChunk();
  const chunkEvents = await inbox.queryFilter(chunkFilter);
  const byArtifact = new Map();
  for (const log of chunkEvents) {
    const id = log.args.artifactId;
    if (!byArtifact.has(id)) byArtifact.set(id, new Set());
    byArtifact.get(id).add(Number(log.args.chunkIndex));
  }

  const artifactEntries = [...byArtifact.entries()].map(([artifactId, indices]) => ({
    artifactId,
    chunkCount: indices.size,
    minIndex: Math.min(...indices),
    maxIndex: Math.max(...indices),
  }));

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
    publishedArtifactCount: published.artifactCount.toString(),
    licenseNoticeBytes: Buffer.byteLength(notice, "utf8"),
    licenseNoticeHead: notice.slice(0, 60),
    maxManifestBytes: (await manifest.MAX_MANIFEST_BYTES()).toString(),
    artifacts: artifactEntries,
  };

  const problems = [];
  if (expectedCommitment && published.dosImageCommitment.toLowerCase() !== expectedCommitment.toLowerCase()) {
    problems.push("The published image commitment does not match the image.");
  }
  if (expectedArtifactHash && artifactEntries.length > 0) {
    const hashes = chunkEvents
      .filter((log) => log.args.artifactId === artifactEntries[0].artifactId)
      .map((log) => log.args.artifactHash);
    if (!hashes.every((hash) => hash.toLowerCase() === expectedArtifactHash.toLowerCase())) {
      problems.push("The chunk events carry a different artifact hash.");
    }
  }
  if (expectedChunkCount > 0 && artifactEntries.length > 0 &&
      artifactEntries[0].chunkCount !== expectedChunkCount) {
    problems.push(`The chain holds ${artifactEntries[0].chunkCount} distinct chunks, expected ${expectedChunkCount}.`);
  }
  if (expectedChunkCount > 0 && artifactEntries.length > 0) {
    const { minIndex, maxIndex } = artifactEntries[0];
    if (minIndex !== 0 || maxIndex !== expectedChunkCount - 1) {
      problems.push(`The chunk indices run from ${minIndex} to ${maxIndex}, expected 0 to ${expectedChunkCount - 1}.`);
    }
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

#!/usr/bin/env node
/**
 * Downloads the MIT-licensed MS-DOS sources and build toolchain, and verifies
 * every file against the Git blob SHA-1 that GitHub reports.
 *
 * The tree is written outside the repository (or into a gitignored directory)
 * because it is a third-party artifact, not project source.
 *
 * Usage:
 *   node tools/msdos-build/fetch-msdos-sources.mjs [--out <dir>] [--ref main]
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

const UPSTREAM = "https://api.github.com/repos/microsoft/MS-DOS";
const RAW = "https://raw.githubusercontent.com/microsoft/MS-DOS";
const WANTED = [
  "v4.0/LICENSE",
];
// The whole source tree is fetched recursively.
const TREES = [
  "v4.0/src",
];

const args = process.argv.slice(2);
let outDir = path.join(repoRoot, "vendor", "ms-dos");
let ref = "main";
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === "--out") outDir = path.resolve(args[++index]);
  else if (args[index] === "--ref") ref = args[++index];
}

async function listTree(remotePath) {
  const response = await fetch(`${UPSTREAM}/contents/${remotePath}?ref=${ref}`, {
    headers: { "user-agent": "bcos-build-fetch" },
  });
  if (!response.ok) {
    throw new Error(`Cannot list ${remotePath}: HTTP ${response.status}`);
  }
  const entries = await response.json();
  return Array.isArray(entries) ? entries : [];
}

async function download(remotePath, target) {
  const response = await fetch(`${RAW}/${ref}/${remotePath}`, {
    headers: { "user-agent": "bcos-build-fetch" },
  });
  if (!response.ok) {
    throw new Error(`Cannot download ${remotePath}: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return bytes;
}

/** Git blob SHA-1 of a file, the same value GitHub reports for a path. */
function gitBlobSha(filePath) {
  const result = spawnSync("git", ["hash-object", filePath], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git hash-object failed for ${filePath}`);
  return result.stdout.trim();
}

async function fetchTree(remotePath, localPath, expected) {
  const entries = await listTree(remotePath);
  for (const entry of entries) {
    if (entry.type === "file") {
      const target = path.join(localPath, entry.name);
      await download(`${remotePath}/${entry.name}`, target);
      const actual = gitBlobSha(target);
      if (entry.sha !== actual) {
        throw new Error(
          `Integrity failure for ${remotePath}/${entry.name}: expected ${entry.sha}, got ${actual}.`,
        );
      }
      if (expected !== undefined) expected.push({ path: `${remotePath}/${entry.name}`, sha: actual, size: entry.size });
      continue;
    }
    if (entry.type === "dir") {
      await fetchTree(`${remotePath}/${entry.name}`, path.join(localPath, entry.name), expected);
    }
  }
}

async function main() {
  const verified = [];
  for (const remotePath of WANTED) {
    const target = path.join(outDir, remotePath);
    await download(remotePath, target);
    const actual = gitBlobSha(target);
    const entries = await listTree(path.dirname(remotePath));
    const entry = entries.find((item) => item.name === path.basename(remotePath));
    if (entry === undefined) throw new Error(`Upstream lost ${remotePath}.`);
    if (entry.sha !== actual) {
      throw new Error(`Integrity failure for ${remotePath}: expected ${entry.sha}, got ${actual}.`);
    }
    verified.push({ path: remotePath, sha: actual, size: entry.size });
  }

  // The build toolchain and the whole source tree are fetched recursively.
  for (const tree of TREES) {
    await fetchTree(tree, path.join(outDir, tree), verified);
  }

  fs.writeFileSync(
    path.join(outDir, "verified-manifest.json"),
    `${JSON.stringify({ ref, files: verified }, null, 2)}\n`,
  );

  console.log(JSON.stringify({
    outDir,
    ref,
    files: verified.length,
    totalBytes: verified.reduce((total, file) => total + (file.size ?? 0), 0),
    manifest: path.join(outDir, "verified-manifest.json"),
  }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

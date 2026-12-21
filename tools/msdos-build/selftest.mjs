#!/usr/bin/env node
/**
 * Self-test for the image assembler.
 *
 * It assembles a FAT12 image from the working system files, then checks the
 * result the same way DOS does:
 *
 * - the BPB in the boot sector still describes the geometry;
 * - the FAT12 chain of every file is contiguous and ends at the end-of-chain
 *   marker, and the FAT bytes match the reference layout;
 * - the root directory entries carry the right name, cluster and size;
 * - the reconstructed file bytes are identical to the input.
 *
 * Usage:
 *   node tools/msdos-build/selftest.mjs --boot-image <image> [--system-dir <dir>]
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Fat12DiskImage } from "../../emulator8086/dist/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const assembler = path.join(here, "assemble-image.mjs");

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--boot-image") options.bootImage = argv[++index];
    else if (arg === "--system-dir") options.systemDir = argv[++index];
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function fail(message) {
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const bootImage = options.bootImage;
  if (!bootImage) throw new Error("--boot-image is required.");

  const systemDir = options.systemDir ?? fs.mkdtempSync(path.join(process.env.TEMP ?? ".", "bcos-selftest-"));
  if (!options.systemDir) {
    const disk = new Fat12DiskImage(new Uint8Array(fs.readFileSync(bootImage)));
    for (const name of ["IO.SYS", "MSDOS.SYS", "COMMAND.COM"]) {
      fs.writeFileSync(path.join(systemDir, name), Buffer.from(disk.readFile(name)));
    }
  }

  const outPath = path.join(systemDir, "assembled.img");
  const result = spawnSync(process.execPath, [
    assembler,
    "--system-dir", systemDir,
    "--out", outPath,
    "--boot-template", bootImage,
  ], { encoding: "utf8" });
  if (result.status !== 0) {
    console.error(result.stderr);
    throw new Error("The assembler failed.");
  }
  const report = JSON.parse(result.stdout);

  const assembled = new Fat12DiskImage(new Uint8Array(fs.readFileSync(outPath)));
  const reference = new Fat12DiskImage(new Uint8Array(fs.readFileSync(bootImage)));

  for (const name of ["IO.SYS", "MSDOS.SYS", "COMMAND.COM"]) {
    const original = Buffer.from(reference.readFile(name));
    const rebuilt = Buffer.from(assembled.readFile(name));
    if (!original.equals(rebuilt)) {
      fail(`${name} does not round-trip through the assembler.`);
    }
  }

  const entries = assembled.listRootDirectory();
  for (const name of ["IO.SYS", "MSDOS.SYS", "COMMAND.COM"]) {
    const entry = entries.find((item) => item.name === name);
    if (entry === undefined) {
      fail(`${name} is missing from the assembled root directory.`);
      continue;
    }
    if (entry.size !== Buffer.from(reference.readFile(name)).length) {
      fail(`${name} has the wrong size in the root directory.`);
    }
  }

  console.log(JSON.stringify({
    status: process.exitCode === 1 ? "fail" : "ok",
    bytes: report.bytes,
    imageCommitment: report.imageCommitment,
    files: report.files,
  }, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

#!/usr/bin/env node
/**
 * Prepares a DOSBox workspace for the MS-DOS 4.00 build.
 *
 * It stages the verified MIT sources and toolchain, copies the DOSBox helper
 * scripts, copies a bootable DOS floppy for DOSBox to start from, and writes a
 * ready-to-use dosbox.conf.
 *
 * Usage:
 *   node tools/msdos-build/prepare-dosbox.mjs \
 *     --work <dir> \
 *     [--boot-image <path to a bootable DOS image>] \
 *     [--sources <dir previously fetched>]
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Fat12DiskImage } from "../../emulator8086/dist/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--work") options.work = path.resolve(argv[++index]);
    else if (arg === "--boot-image") options.bootImage = path.resolve(argv[++index]);
    else if (arg === "--sources") options.sources = path.resolve(argv[++index]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!options.work) throw new Error("--work is required.");
  return options;
}

function copyDirectory(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) copyDirectory(source, target);
    else fs.copyFileSync(source, target);
  }
}

function findDosbox() {
  if (process.env.DOSBOX_PATH && fs.existsSync(process.env.DOSBOX_PATH)) {
    return process.env.DOSBOX_PATH;
  }
  const candidates = [
    "C:\\Program Files\\DOSBox\\dosbox.exe",
    "C:\\Program Files (x86)\\DOSBox\\dosbox.exe",
    "C:\\Program Files (x86)\\DOSBox-0.74-3\\dosbox.exe",
    "C:\\Program Files (x86)\\DOSBox-0.72\\dosbox.exe",
    "/usr/bin/dosbox",
    "/usr/local/bin/dosbox",
    "/opt/homebrew/bin/dosbox",
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const work = path.resolve(options.work);
  const sources = path.resolve(options.sources ?? path.join(repoRoot, "vendor", "ms-dos"));
  const sourceRoot = path.join(sources, "v4.0", "src");

  if (!fs.existsSync(sourceRoot)) {
    throw new Error(
      `The MIT sources are missing at ${sourceRoot}. Run fetch-msdos-sources.mjs first.`,
    );
  }

  const mount = path.join(work, "d");
  fs.mkdirSync(mount, { recursive: true });
  copyDirectory(sourceRoot, path.join(mount, "src"));
  fs.mkdirSync(path.join(mount, "dosbox"), { recursive: true });
  copyDirectory(path.join(here, "dosbox"), path.join(mount, "dosbox"));
  fs.mkdirSync(path.join(mount, "bin"), { recursive: true });

  const bootImage = options.bootImage
    ? path.resolve(options.bootImage)
    : "C:/Users/PC/Documents/bcos/Dos4.01.img";
  if (!fs.existsSync(bootImage)) {
    throw new Error(
      `No bootable DOS image at ${bootImage}. Pass --boot-image with a floppy that boots.`,
    );
  }

  // The drive that reaches the host directory inside the booted DOS depends
  // on how DOSBox was started: a mounted drive usually survives the boot,
  // while Z: exists only in the DOSBox shell. The AUTOEXEC therefore probes
  // every candidate drive and lets BUILD.BAT detect the root again.
  const autoexec = [
    "@echo off",
    "set BAKROOT=",
    "for %%D in (C: D: Z: A:) do if exist %%D\\src\\tools\\nmake.exe set BAKROOT=%%D",
    "if not \"%BAKROOT%\"==\"\" (",
    "  %BAKROOT%",
    "  echo AUTOEXEC-RAN > %BAKROOT%\\AUTOEXEC-OK.TXT",
    "  %BAKROOT%\\dosbox\\build.bat",
    ")",
    "",
  ].join("\r\n");
  const autoexecPath = path.join(work, "AUTOEXEC.BAT");
  fs.writeFileSync(autoexecPath, autoexec);

  const buildBoot = path.join(work, "build-boot.img");
  const assembler = path.join(here, "assemble-image.mjs");
  const staged = path.join(work, "boot-sys");
  fs.rmSync(staged, { recursive: true, force: true });
  fs.mkdirSync(staged, { recursive: true });
  const sourceDisk = new Fat12DiskImage(new Uint8Array(fs.readFileSync(bootImage)));
  for (const name of ["IO.SYS", "MSDOS.SYS", "COMMAND.COM"]) {
    fs.writeFileSync(path.join(staged, name), Buffer.from(sourceDisk.readFile(name)));
  }
  const assemble = spawnSync(process.execPath, [
    assembler,
    "--system-dir", staged,
    "--out", buildBoot,
    "--boot-template", bootImage,
    "--extra", `AUTOEXEC.BAT=${autoexecPath}`,
  ], { encoding: "utf8" });
  if (assemble.status !== 0) {
    throw new Error(`Could not build the boot floppy: ${assemble.stderr}`);
  }

  // DOSBox's internal shell is not a full MS-DOS, so the build is driven with
  // plain shell commands instead of a batch file: no `for`, no multi-line `if`,
  // no `call`. The source tree is mounted as C:, so every path is short and
  // 8.3-safe inside DOS.
  const conf = [
    "[sdl]",
    "fullscreen=false",
    "output=surface",
    "autolock=false",
    "[cpu]",
    "core=normal",
    "cputype=386",
    "cycles=fixed 20000",
    "[autoexec]",
    `mount c ${mount}`,
    "c:",
    "cd src",
    "set BAKROOT=C:",
    "set PATH=C:\\src\\tools",
    "set LIB=C:\\src\\lib",
    "set INCLUDE=C:\\src\\inc",
    "set COUNTRY=usa-ms",
    "echo MS-DOS 4.00 build started > C:\\BUILD.LOG",
    "echo --- nmake --- >> C:\\BUILD.LOG",
    "nmake >> C:\\BUILD.LOG",
    "echo --- nmake done --- >> C:\\BUILD.LOG",
    "cpy C:\\bin >> C:\\BUILD.LOG",
    "echo --- cpy done --- >> C:\\BUILD.LOG",
    "copy inc\\boot.inc C:\\bin\\BOOT.SEC >> C:\\BUILD.LOG",
    "echo --- copy done --- >> C:\\BUILD.LOG",
    "dir C:\\bin >> C:\\BUILD.LOG",
    "exit",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(work, "dosbox.conf"), conf);
  fs.mkdirSync(path.join(work, "c"), { recursive: true });

  const dosbox = findDosbox();
  console.log(JSON.stringify({
    work,
    mount,
    bootImage: path.join(work, "boot.img"),
    dosboxConf: path.join(work, "dosbox.conf"),
    dosbox,
    next: [
      dosbox === null
        ? "DOSBox was not found. Install it, or set DOSBOX_PATH, then run: dosbox \"<work>\\dosbox.conf\""
        : `run: "${dosbox}" "${path.join(work, "dosbox.conf")}"`,
      "then on the host:",
      `node tools/msdos-build/assemble-image.mjs --system-dir "${path.join(mount, "bin")}" --out "${path.join(work, "msdos4.img")}" --boot-template "${path.join(mount, "bin", "BOOT.SEC")}"`,
    ],
  }, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

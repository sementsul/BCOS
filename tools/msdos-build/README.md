# Building an MIT-licensed MS-DOS base image

Goal: produce a bootable DOS base image whose every byte is covered by the
MIT license, so it can be published on-chain with the notice attached.

## What upstream actually ships (verified 2026-12-21)

| Path | Content | Licence |
|---|---|---|
| `v4.0/src/` | MS-DOS **4.00 source** (BIOS, BOOT, CMD, DOS, DEV, SELECT, MEMM, MAPPER) | MIT, IBM + Microsoft |
| `v4.0/src/TOOLS/` | The build toolchain as DOS executables | MIT, Microsoft |
| `v4.0/src/BOOT/MSBOOT.ASM` | Boot sector source | MIT |
| `v2.0/bin/` | MS-DOS **2.00 compiled binaries** (`MSDOS.SYS`, `COMMAND.COM`, `MASM.EXE`, `LINK.EXE`) | MIT, Microsoft |

The toolchain inventory in `v4.0/src/TOOLS/` is what makes the build
possible: `MASM.EXE`, `LINK.EXE`, `LIB.EXE`, `NMAKE.EXE`, the Microsoft C
compiler passes `C1/C1L/C2/C3`, plus `BUILDIDX.EXE` and `BUILDMSG.EXE`.

`SETENV.BAT` documents the environment the build expects:

```bat
set CL=
set LINK=
set MASM=
set COUNTRY=usa-ms
set BAKROOT=d:
set LIB=%BAKROOT%\src\tools\lib
set INIT=%BAKROOT%\src\tools
set INCLUDE=%BAKROOT%\src\tools\inc
set PATH=%BAKROOT%\src\tools
```

`RUNME.BAT` documents the procedure: edit `SETENV.BAT`, run `nmake` at the
top level of `src`, then `cpy.bat <target>` to collect the binaries.

## Step 1 — acquire and verify the sources

```bash
node tools/msdos-build/fetch-msdos-sources.mjs --out vendor/ms-dos
```

The script downloads the sources and the whole toolchain and verifies every
file against the Git blob SHA-1 that GitHub reports, writing
`vendor/ms-dos/verified-manifest.json`. A file that does not match aborts the
fetch. The tree is a third-party artifact and stays out of version control.

## Step 2 — build MS-DOS 4.00 (the part that needs work)

The build runs on DOS, because the whole toolchain is DOS `.EXE`. Two ways:

### 2a. Build inside this project's emulator

This is the intended path and it is now unblocked at the hardware level:

- The emulator boots DOS to an `A>` prompt (verified with a supplied 4.01 image).
- BIOS `INT 13h AH=03h` writes sectors, and `Fat12DiskImage.writeSector()` plus
  `snapshot()` make the disk mutable and persistable.
- The guest therefore has a writable FAT12 volume to unpack the toolchain
  into and to write build output to.

Still required before the build can run unattended:

1. **DOS file-write API in the emulator.** `INT 21h` currently answers the read
   side only. The build needs at least `AH=3Dh` (open), `AH=40h` (write),
   `AH=41h` (delete), `AH=43h` (file attributes), `AH=45h` (duplicate handle),
   `AH=48h` (allocate memory), plus FAT allocation and root-directory
   updates for created files.
2. **A writable image pipeline** that starts from an empty FAT12 volume,
   installs the toolchain files and the sources, and saves the mutated image.
3. **The build driver** that runs `SETENV.BAT`, `nmake` and `cpy.bat` in the
   guest and copies the produced `IO.SYS`, `MSDOS.SYS` and `COMMAND.COM` out.
4. **A bootable image assembler** that writes the boot sector (from
   `MSBOOT.ASM`, assembled by the same MASM), the FAT12 tables, the root
   directory and the system files into a 1.44 MB image.

### 2b. Build on a DOS machine or emulator outside this repository

The same `SETENV.BAT`/`nmake`/`cpy.bat` sequence works on any DOS host with
the toolchain, including a stock DOSBox. The output is then copied into this
project. This is the fallback if the emulator-side work above takes longer
than expected.

## Step 3 — verify the result

```bash
cd emulator8086
npm run boot:diagnose -- path\to\built.img --steps 500000
```

The image must reach a DOS prompt. The 4.01 image that currently boots
prints its banner and repeated `A>` prompts; a 4.00 build should behave the
same way.

## Step 4 — publish

```bash
cd chain
$env:DOS_ARTIFACT_PATH = "path\to\built.img"
$env:DOS_ARTIFACT_NAME = "msdos4"
$env:DOS_ARTIFACT_VERSION = "4.0.0"
npx hardhat run scripts/publish-artifact.cjs --network bscTestnet

$env:DOS_MANIFEST_ADDRESS = "<NetworkManifest>"
$env:DOS_INBOX_ADDRESS = "<DosInbox>"
$env:DOS_MANIFEST_ARTIFACTS = "manifest.json"
$env:DOS_MANIFEST_VERSION = "1"
$env:DOS_STATE_SCHEMA = "0x...0001"
$env:DOS_VM_VERSION = "1"
$env:DOS_IMAGE_COMMITMENT = "0x<keccak256 of the built image>"
$env:DOS_LICENSE_NOTICE_FILE = "docs\msdos-mit-notice.txt"
npx hardhat run scripts/publish-manifest.cjs --network bscTestnet
```

The manifest stores the MIT notice on chain next to the artifact commitment,
so every published copy carries the required notice.

## Faster alternative

`v2.0/bin/` already contains the compiled MS-DOS 2.00 system files under MIT
(`MSDOS.SYS`, `COMMAND.COM`). Assembling a bootable FAT12 image from those two
MIT-licensed files plus a boot sector produces a publishable base image
without any build work. It is a DOS 2.00 rather than a DOS 4.00, and the
feature set is correspondingly smaller, so it is a useful fallback and a good
end-to-end rehearsal of the publication pipeline — not a replacement for the
4.00 build.

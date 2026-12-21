# Base image license and provenance

Verified against the upstream repository on 2026-12-21. This file records
what was actually checked, so the claim is reproducible.

## Source of truth

Repository: <https://github.com/microsoft/MS-DOS>

| File | Verified content |
|---|---|
| `LICENSE` (repo root) | MIT License, "Copyright (c) Microsoft Corporation." |
| `README.md` | "All files within this repo are released under the MIT License as per the LICENSE file stored in the root of this repo." |
| `v4.0/LICENSE` | MIT License, "Copyright (c) IBM and Microsoft Corporation." |
| `v4.0/` | `src/` plus its own MIT `LICENSE` — **source code only** |
| `v2.0/` | `source/` and `bin/` — source **and compiled binaries** |
| `v1.25/` | source and compiled binaries |

## What MIT permits

The MIT license grants, free of charge, the right to use, copy, modify,
merge, publish, distribute, sublicense and sell copies, including for
commercial purposes, **subject to one condition**: "The above copyright notice
and this permission notice shall be included in all copies or substantial
portions of the Software."

Trademarks are excluded: the repository states that use of Microsoft
trademarks or logos is governed by Microsoft's Trademark & Brand Guidelines,
and that modified versions must not imply Microsoft sponsorship.

## Consequences for this project

1. **The MIT notice must travel with the artifacts.** Publishing a base image
   to a public chain is distribution, so the copyright notice and the
   permission notice must be included. `NetworkManifest` therefore stores the
   notice string on chain (`licenseNotice`, emitted as
   `ManifestLicenseNotice`) and `publish-manifest.cjs` requires
   `DOS_LICENSE_NOTICE_FILE`. Every copy of the artifact can be paired with
   the notice anchored next to it.
2. **Do not imply Microsoft sponsorship.** The manifest may carry the notice,
   but nothing in the project may suggest that Microsoft endorses BCOS.
3. **The v4.0 source is jointly developed with IBM.** The v4.0 directory
   carries its own MIT file naming IBM and Microsoft as copyright holders.
   That notice is the one that must be used for anything built from the v4.0
   source.

## Open item that this does not close

The upstream repository ships **compiled binaries only for v1.25 and v2.0**.
For v4.0 it ships **source code only**. The image this project currently
boots (`Dos4.01.img`, 1,474,560 bytes) is a compiled MS-DOS **4.01** binary,
which is a later Microsoft revision whose source was not published in that
repository.

The MIT grant covers the v4.00 **source**; a binary compiled from it is also
MIT-licensed. It does not, by itself, establish the licence basis for a
prebuilt **4.01** binary.

## The build is feasible

`v4.0/src/TOOLS/` contains the complete build toolchain as DOS executables:
`MASM.EXE`, `LINK.EXE`, `LIB.EXE`, `NMAKE.EXE`, the Microsoft C compiler passes
`C1/C1L/C2/C3`, plus `BUILDIDX.EXE` and `BUILDMSG.EXE`. `SETENV.BAT` and
`RUNME.BAT` document the environment and the `nmake` / `cpy.bat` sequence.

So the base image can be built from the MIT sources rather than taken from a
third party. Two paths:

1. **Build inside this project's emulator.** The emulator already boots DOS
   to a prompt, and BIOS `INT 13h AH=03h` now writes sectors, so the guest
   has a writable volume. What is still missing is the DOS file-write API in
   the emulator (`INT 21h` open/write/delete plus FAT and directory updates),
   the image assembler and the build driver. The procedure is written down in
   `tools/msdos-build/README.md`.
2. **Build on any DOS host** (including a stock DOSBox) with the same
   `SETENV.BAT` / `nmake` / `cpy.bat` sequence, and copy the output in.

A faster rehearsal is available: `v2.0/bin/` already contains the compiled
MS-DOS 2.00 system files (`MSDOS.SYS`, `COMMAND.COM`) under MIT, so a
bootable FAT12 image can be assembled from MIT-licensed bytes today. That
gives a DOS 2.00 rather than a DOS 4.00, so it is a fallback and a
publication-pipeline rehearsal, not a replacement for the 4.00 build.

Until the 4.00 build exists, the published network version must not claim
that the 4.01 image is MIT-licensed. The repository therefore keeps the
image out of version control and out of the published manifest by default,
and the manifest carries the MIT notice on chain so that every published copy
satisfies the attribution condition.

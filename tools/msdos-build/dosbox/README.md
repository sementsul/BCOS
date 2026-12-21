# DOSBox build kit — MS-DOS 4.00 from MIT sources

You run the DOS-only part in DOSBox; the host scripts do the rest.

## Where the repository lives

All commands below are run from the repository root:

```powershell
cd C:\Users\PC\Documents\deepseek-harness\default-workspace\bcos-repo
```

The scripts also accept absolute paths, so they work from any directory.

## What you need

- Node.js 18+ (host)
- DOSBox. On this machine it is already installed at
  `C:\Program Files (x86)\DOSBox-0.72\dosbox.exe`; `prepare-dosbox.mjs`
  detects it and prints the exact command to run. Set `DOSBOX_PATH` if it
  lives somewhere else.
- Git (the fetch script verifies files with `git hash-object`)

## Step 1 — fetch the MIT sources (host)

```powershell
node tools\msdos-build\fetch-msdos-sources.mjs --out vendor\ms-dos
```

This downloads the MS-DOS 4.00 sources and the build toolchain
(`MASM.EXE`, `LINK.EXE`, `NMAKE.EXE`, the Microsoft C compiler passes) and
verifies every file against the Git blob SHA-1 that GitHub reports. A mismatch
aborts. It writes `vendor\ms-dos\verified-manifest.json`.

## Step 2 — prepare the DOSBox workspace (host)

```powershell
node tools\msdos-build\prepare-dosbox.mjs --work build-work
```

This creates:

```
build-work/
  boot.img        a bootable DOS floppy for DOSBox to start from
  d/              the IMGMOUNT-ed drive with the sources, tools and scripts
    src/          v4.0/src (BIOS, BOOT, CMD, DOS, DEV, SELECT, MEMM, ...)
    dosbox/       SETENV.BAT, BUILD.BAT, VERIFY.BAT
    bin/          where the build writes its output
  dosbox.conf     ready-to-use DOSBox configuration
```

If your bootable DOS image is somewhere else, add
`--boot-image "C:\path\to\image.img"`.

## Step 3 — run the build in DOSBox

```powershell
& "C:\Program Files (x86)\DOSBox-0.72\dosbox.exe" "build-work\dosbox.conf"
```

**You have to press Enter twice.** MS-DOS 4.01 asks for the date and the time
on every cold boot:

```
Current date is Mon 12-21-2026
Enter new date (mm-dd-yy): _
```

Press Enter to accept the shown date, then Enter to accept the time. After
that the build starts automatically.

### Why it is built this way

Three DOSBox behaviours shape the design, all confirmed on this machine:

- **Booting a floppy resets the drive table.** A `mount c` done before the
  `boot` may or may not survive it, and DOSBox drops to its own `Z:` prompt
  in the shell.
- **DOSBox's internal `mount` command is not available inside a booted DOS.**
  Typing `mount c ...` there gives "Bad command or file name".
- **Z: does not exist inside a booted DOS.** It only exists in the DOSBox
  shell, so `z:` inside the booted system gives "Invalid drive
  specification".
- **DOSBox's `cd` requires a DOS 8.3 path**, so the long host path cannot be
  used to change the working directory.

The build therefore does not guess any drive. `BUILD.BAT` and `SETENV.BAT`
look for `src\tools\nmake.exe` on `C:`, `D:`, `Z:` and `A:` and use whichever
drive has it. `AUTOEXEC.BAT` on the floppy does the same probing before it
starts the build. The configuration mounts the work directory as `C:` before
booting, which is the case that works.

### What the floppy contains

`prepare-dosbox.mjs` assembles `build-work\build-boot.img` from the working
DOS system files plus an `AUTOEXEC.BAT` that probes the drives and runs the
build. If the AUTOEXEC does not start, check the host for
`build-work\d\AUTOEXEC-OK.TXT` and `build-work\d\BUILD.LOG`.

### Manual fallback

If the automatic start does not happen, type this at the DOS prompt:

```
c:
dir
dir src\tools
c:\dosbox\build.bat
```

Watch the DOSBox window. If a step fails, the screen shows the error, and
`BUILD.LOG` in the work directory has the details.

When it prints "Build finished", close DOSBox.

## Step 4 — assemble the publishable image (host)

```powershell
node tools\msdos-build\assemble-image.mjs `
  --system-dir "build-work\d\bin" `
  --out "build-work\msdos4.img" `
  --boot-template "build-work\d\bin\BOOT.SEC"
```

It prints the image commitment (keccak256) and writes a `manifest.json` next
to the image.

## Step 5 — verify that the built image boots

```powershell
cd emulator8086
npm run boot:diagnose -- "..\build-work\msdos4.img" --steps 500000 --enter-count 10
```

The image must reach a DOS prompt. This exact path is already proven: an
image assembled by this script from the working system files boots to the
`A>` prompt in the project emulator.

## Step 6 — publish to BSC

```powershell
cd ..\chain
$env:DOS_INBOX_ADDRESS = "<DosInbox address>"
$env:DOS_ARTIFACT_PATH = "..\build-work\msdos4.img"
$env:DOS_ARTIFACT_NAME = "msdos4"
$env:DOS_ARTIFACT_VERSION = "4.0.0"
npx hardhat run scripts/publish-artifact.cjs --network bscTestnet

$env:DOS_MANIFEST_ADDRESS = "<NetworkManifest address>"
$env:DOS_INBOX_ADDRESS = "<DosInbox address>"
$env:DOS_MANIFEST_ARTIFACTS = "..\build-work\manifest.json"
$env:DOS_MANIFEST_VERSION = "1"
$env:DOS_STATE_SCHEMA = "0x0000000000000000000000000000000000000000000000000000000000000001"
$env:DOS_VM_VERSION = "1"
$env:DOS_IMAGE_COMMITMENT = "<keccak256 of the built image>"
$env:DOS_LICENSE_NOTICE_FILE = "..\docs\msdos-mit-notice.txt"
npx hardhat run scripts/publish-manifest.cjs --network bscTestnet
```

The manifest stores the MIT notice on chain next to the artifact
commitment, so every published copy carries the required attribution.

## If the build fails

- `nmake` errors usually mean the environment paths in `SETENV.BAT` are wrong.
  They point at `D:`; if you mount the drive elsewhere, edit
  `build-work\d\dosbox\SETENV.BAT`.
- The compiler passes need `src\tools\lib` and `src\tools\inc`; those
  directories ship with the sources.
- If `BOOT.SEC` is not produced, build it manually inside DOS:
  `cd D:\src\boot`, `nmake`, then copy the produced file to `D:\bin\BOOT.SEC`.
  Without a boot sector the image cannot be assembled — use a boot sector
  from another image only for local testing, never for publication.

# Agent instructions for BCOS

## Objective

Build Chain ID `32902` as a deterministic network whose contracts are DOS `.COM`
programs. Use BNB Smart Chain as settlement/data availability. Do not add EVM
bytecode execution. MetaMask compatibility means signed native transactions and
an Ethereum-style RPC surface only.

## Build, run and test

```powershell
Set-Location emulator8086
npm run build
npm run test
npm run boot:diagnose -- <image> --steps 500000

Set-Location ..\node
npm run build
npm test

Set-Location ..\worker
npm run build
npm test
```

The Docker/Hardhat network tests in `chain/` have not yet been verified in this
environment; say so if asked.

## DOS/8086 rules

- The executable contract format is DOS `.COM` only.
- A `.COM` program starts at `PSP:0100`. The PSP is a 256-byte structure;
  DOS programs do not receive EVM calldata or a EVM ABI.
- The portable INT 60h API covers functions `01h` through `0Bh`, plus
  `0Ch` for a chain-ID word (`32902`) and `0Dh` for the accounting of the
  exchange. `AH=05h` does not contain the chain ID;
  use `AH=0Ch` for a versioned chain domain.
- The exchange call `AH=0Dh` takes the calldata of the call with its first
  byte replaced by the operation, and answers with a flag and two words. A
  refused operation fails the whole call, so the block keeps nothing of it.
- Determinism mechanisms:
  - Count executed instructions rather than wall-clock time for hardware
    delivery, instruction and interrupt accounting (CPU scheduling uses this).
  - `IC`/`ALU` instructions must use immediate lengths and flags of the
    ISA, never guest DOS versions.
  - `CMPS` compares `DS:SI` with `ES:DI`; `SCAS` compares accumulator
    with `ES:DI`.
- Hardware access is deterministic and injectable through:
  - `Css8086#setHardwareInterrupt()` (timer, INT 08h)
  - `Cpu8086#setKeyboardInterrupt()` (keyboard, INT 09h)
  - `BiosServices#setHardwareInterrupt()` (verified BIOS services).

## DOS boot diagnostics

`emulator8086/scripts/boot-diagnostic.mjs` accepts the following options:

```text
<image>
  --steps N
  --enter-count N
  --text TEXT
  --timer-interval N
  --keyboard-interval N
  --allow-trailing-sectors
```

It emits a JSON report including output, registers, IVT mappings call sites,
port accesses, and recent trace.

## Network protocol constraints

- BCOS logical transactions are signed EVM-style Legacy or EIP-1559 envelopes
  validated by chain ID `32902`.
- A production bridge must wait for finalized BSC proofs and must never mint
  from an arbitrary relayer claim, unfinalized event or transaction hash.
- The current `DosInbox` contract publishes signed envelopes and snapshot
  anchors. It does **not** implement a token bridge.
- The verified current DOS boot image is `Dos4.01.img`. `msdos4m.img` has no
  root `COMMAND.COM` and is not a user-ready DOS boot image.

## CLI/MCP surface

- `emulator8086/scripts/run-com.mjs` is the JSON command-line `.COM` runner.
- `emulator8086/scripts/mcp-server.mjs` exposes `simulate_com_tx` and
  `diagnose_dos_image` as local MCP tools.
- `examples/counter-com/COUNTER.asm` and `counter.com` are durable
  demonstrations of the COM ABI.

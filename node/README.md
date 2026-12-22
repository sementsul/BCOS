# BCOS Execution Client

This directory is the isolated TypeScript workspace for the prototype described in the project specification. The execution client retains Node.js 18/20 compatibility and recommends Node.js 22.19 or newer to match the current Wrangler requirement. It does not modify or replace the historical MS-DOS source tree.

## Repository findings

- The MS-DOS 4.0 source copy specified in the project brief was inspected read-only. Its `src` tree has 1,280 files across 14 top-level areas, including 584 `.asm`, 241 `.inc`, 88 `.h`, and 60 `.c` files, plus build inputs and historical binaries.
- The upstream `microsoft/MS-DOS` repository contains `v4.0/src` and describes these historical sources as static. This BCOS project intentionally does not copy or modify that source tree.
- The source copy used for the audit is outside this project and remains read-only. Its local filesystem path is intentionally not recorded here.

## Initial technical decisions

- Target Node.js 18/20 compatibility and TypeScript; use ES modules with Node's `NodeNext` resolution and an ES2022 language target.
- Enable strict type checking, including `noUncheckedIndexedAccess`; keep runtime dependencies out until a later stage proves they are needed.
- Compile TypeScript from `src/` into `dist/`. Keep generated output and installed dependencies out of source control.
- Keep shared emulator and protocol code portable to the Workers runtime: avoid Node-only APIs in the execution core; use Node APIs only in development adapters and tests.
- The current emulator is a deterministic TypeScript prototype. It does not boot DOS or modify the historical source tree.
- At Stage 5, DOS-specific integration must be delivered as a separate patch or driver. Preserve upstream historical source files and make a backup before any separately approved source edits.

## Corrected deployment architecture

- **BNB Smart Chain is the durable data/anchor layer.** Publish versioned DOS boot artifacts and `.COM` contract artifacts through an on-chain registry/inbox, with content hashes and chunked data. The Worker indexes confirmed BSC transactions/events and replays the logical execution history.
- **Cloudflare Workers hosts the HTTP JSON-RPC and the portable 8086 execution core.** Treat Workers as request-scoped compute, not a persistent machine: load a verified base snapshot, enforce instruction/gas and platform CPU limits, and persist derived results through the state layer.
- **D1 is the proposed durable, rebuildable index/state store; KV is an optional cache only.** KV consistency is not suitable for authoritative nonce/balance updates. A cache miss or corrupt index must be recoverable by replaying confirmed BSC data; D1 checkpoints must be tied to a BSC block/hash.
- **Bots can run the same execution core locally.** A prototype Node SDK, loopback RPC CLI, and Dockerfile are available; the local RPC supports isolated `eth_call`/`eth_estimateGas` for DOS `.COM` code, but does not synchronize with BSC. Keep local and Worker storage/network adapters separate as the state/indexing pipeline is implemented.
- **Fast state sync uses verifiable snapshots.** Publish compressed snapshots through IPFS or BNB Greenfield and anchor their digest, schema/VM version, and BSC checkpoint block/hash on-chain. A new node verifies the bytes, then replays the confirmed BSC tail and handles reorgs; a snapshot without provenance is not trusted.
- **Use calldata/events as the baseline publication route.** Do not rely on blobs as the sole permanent source: first verify BSC support and retention, and keep content hashes plus a durable on-chain copy/commitment. Split large artifacts into bounded chunks and verify the assembled digest; do not assume the complete source tree can fit in one deployment.
- **BSC data availability is not itself DOS execution consensus.** Workers and D1 compute/serve DOS state off-chain. The current Node `eth_sendRawTransaction` path is a disposable local-only chain and is not connected to `DosInbox`; production transaction RPC still requires a defined inbox envelope and a mapping from logical blocks, hashes, receipts, nonces, and gas to BSC carrier transactions. The requested EVM JSON-RPC compatibility must be validated against this mapping, not assumed from method names alone.
- Start with HTTP JSON-RPC. Add WebSocket subscriptions only after selecting the Workers-compatible connection and event-delivery model.

## Implementation roadmap

### Current progress

The Stage 2 foundation now includes a 1 MiB real-mode memory buffer with immutable base snapshots and isolated execution forks, a DOS `.COM`/PSP loader, bigint gas accounting, and a deterministic 8086 instruction subset: register/immediate and ModRM `MOV`, arithmetic and logic, decimal/ASCII adjust, shifts/rotates, multiply/divide, flags/conditional branches, REP string operations, stack operations, near/far calls and returns, `LES`/`LDS`, `INT`, and `HLT`. REP executes one iteration per metered CPU step, respecting both gas and instruction limits. A typed INT 60h dispatcher implements calls `01h`–`0Bh`, including storage, context, native-value transfers, Keccak-256, EVM-style `ecrecover`, nested state savepoints, event logs, and U256 operations. `DosNode.simulateCom()` can run with call context and always rolls its state fork back; nested calls resolve stored `.COM` code recursively by default, with an optional host override. These parts have focused tests, but many 8086/80286 instructions, DOS cold boot/base image, complete runtime semantics, and the production execution pipeline are still missing.

The in-memory account/nonce/code/storage manager, loopback Node RPC, and Cloudflare Worker remain prototypes. The local Node RPC accepts chain-protected Legacy and EIP-1559 transactions, supports value transfers and `.COM` deployment/calls, and exposes transaction/receipt/log queries against an ephemeral single-transaction-per-block model. These locally generated blocks are not BSC blocks; state is in-memory, fee accounting and block metadata are simplified, and emulator gas is not EVM gas. `eth_call` and `eth_estimateGas` run in a state transaction that is always rolled back. The Worker indexes confirmed `DosInbox` events into D1 and rewinds to a matching checkpoint after detected reorgs, but D1 account rows are not populated from BSC and opaque envelopes are not executed. Full EVM compatibility, Engine API, and durable account-state derivation remain unimplemented.

The Node core has a strict RLP codec and a signed-transaction decoder for EIP-155-protected Legacy and EIP-1559 transactions. It checks canonical encoding, chain ID, fee bounds, and low-`s` signatures, then recovers the sender and calculates signing/transaction hashes. The local executor provides no standard typed transaction support beyond EIP-1559 and Legacy, and its block/receipt records are prototype-only rather than EVM consensus artifacts. Decoder hashes and recovered addresses are checked against independent ethers-generated fixtures.

The package also exports reference constant-product AMM math for quote, exact-input/exact-output swaps with a 0.3% fee, and LP mint/burn amount calculations. The node keeps the accounting of the exchange behind the system call `INT 60h AH=0Dh`: the balances, the allowances, the reserves and the shares live in the state of the chain, and the contracts under `contracts/dex` are the doors to that accounting.

### INT 60h syscall ABI in the current emulator

`createInt60Handler()` is exported by the package. The syscall number is `AH`; `CF` is set and `AX=1` on a rejected/unsupported operation. Integer words below use 32-byte, big-endian EVM representation unless specified otherwise.

| AH | Current register and memory convention |
|---|---|
| `01h` | Read call calldata to `DS:DX`, bounded by `CX`; `AX` receives its length. |
| `02h` | Return `CX` bytes from `DS:DX` and halt successfully. |
| `03h` | Read storage key from `DS:SI`; write its 32-byte value to `ES:DI`. |
| `04h` | Read storage key from `DS:SI` and value from `DS:DX`. |
| `05h` | Write the 108-byte context to `ES:DI`: sender, origin, value, block number, timestamp, contract address. |
| `06h` | Transfer BNB from the current contract to the 20-byte recipient at `DS:SI`; amount is at `DS:DX`. |
| `07h` | Hash `CX` bytes at `DS:SI`; write the 32-byte Keccak-256 digest to `ES:DI`. |
| `08h` | Read the 128-byte EVM `ecrecover` input at `DS:SI`; write the 32-byte zero-padded address (or zero for an invalid signature) to `ES:DI`. |
| `09h` | Target address at `DS:SI`, value at `DS:DX`, calldata pointer at `DS:BX` with length `CX`, output at `ES:DI` bounded by `BP`. Stored `.COM` code executes recursively by default; state changes merge only on success. A host callback can override the default. |
| `0Ah` | A topic count byte and up to four 32-byte topics start at `DS:SI`; event data is at `DS:DX` with length `CX`. |
| `0Bh` | `AL` selects `ADD=0`, `SUB=1`, `MUL=2`, `DIV=3`, `SQRT=4`, or `MULDIV=5`; operands are consecutive 32-byte words from `DS:SI`, result is at `ES:DI`. |

These are prototype syscall conventions, not a DOS driver ABI. `CF` is set and `AX=1` for unsupported or rejected calls; successful calls clear `CF`, and `AH=01h`/`02h` return the copied byte count in `AX`. Gas costs are deterministic constants in `src/int60.ts` and do not claim equivalence with EVM opcode gas.

### Stage 2 — 8086/80286 emulator and INT 60h

Implement a deterministic 1 MiB real-mode memory model, CPU/register state, cold-boot base snapshot and isolated transaction/call forks in a Workers-compatible execution core. Add instruction and syscall gas accounting, bounds checks, and INT 60h services 01h–0Bh, including nested calls, log capture, rollback, and U256 operations. Add focused tests for snapshot isolation, deterministic execution, gas exhaustion, memory boundaries, syscall behavior, and nested rollback; measure worst-case CPU against Workers limits.

**Exit criteria:** repeatable execution from the same snapshot; transaction-level state/log changes commit only on success; exhausting gas terminates execution and rolls back.

### Stage 3 — state manager and EVM JSON-RPC

Define typed account, BNB balance, nonce, bytecode, and 32-byte storage models. Implement a BSC indexer/inbox adapter and D1-backed derived state with block-hash checkpoints; use KV only as a disposable read cache. The Node RPC currently supports an isolated local execution path; resolve and document the logical-to-carrier mapping before connecting it to BSC or exposing the same transaction behavior through the Worker. Extend both adapters into an indexed, verifiable chain client with snapshot restore/replay for bot deployments.

**Exit criteria:** state can be rebuilt from confirmed BSC data; checkpoints are reorg-aware; nonce/fee updates are atomic; deploy/call/read flows and receipts/logs have tests for rejection, rollback, and carrier mapping.

### Stage 4 — FASM DEX contracts and end-to-end pool test

Add buildable USDT and BNB/USDT pool `.COM` examples under `contracts/dex`, with selectors, ABI encoding, storage layout, and standard event topics documented. Add an ethers-based integration test that deploys both contracts, seeds liquidity, performs a BNB-to-USDT swap, and checks reserves and `Swap`/`Sync` logs.

**Exit criteria:** the contract build and end-to-end scenario succeed against the local node, with balances, reserves, and event data matching the scenario.

### Stage 5 — DOS integration and Engine API

Implement deterministic DOS behavior and INT 60h integration in a separately deliverable driver/patch; do not overwrite historical sources. Reconcile the original op-node Engine API requirement with the corrected BSC data-availability/Workers execution architecture before implementing it: Engine API methods are not automatically needed to read BSC data. Add only the methods required by the chosen integration and test request validation, payload/forkchoice handling, and integration boundaries.

**Exit criteria:** DOS integration remains isolated and reproducible; the relationship (or explicit non-use) of op-node Engine API is documented and tested at the integration boundary.

## Commands

- `npm run build` — compile `src/` to `dist/`.
- `npm run typecheck` — run strict TypeScript checks without emitting files.
- `npm test` — build and run the current Node test suite; add focused tests with each behavior increment.
- `npm run rpc` — build and start the loopback JSON-RPC server on `127.0.0.1:8545`; it defaults to ephemeral chain ID 32902 and exposes a limited local transaction/receipt API, executing DOS programs rather than EVM bytecode.

The Cloudflare Worker package is in `../worker`. See [`../DEPLOYMENT.md`](../DEPLOYMENT.md) for local Worker testing and the guarded testnet deployment steps.

The in-process SDK is exported as `createDosNode()`:

```ts
import { createDosNode } from "bcos-rpc-node";

const node = createDosNode();
const result = node.simulateCom(Uint8Array.from([0xb8, 0x34, 0x12, 0xf4]));
console.log(result.registers.ax, result.gasUsed);
```

The `bcos-rpc-node` package is prepared for packing, but has not been published to npm. Its current CPU subset is for diagnostics, not bot trading or EVM simulation.

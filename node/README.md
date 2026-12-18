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
- Stage 1 introduces only project scaffolding and this roadmap. It does not implement emulator behavior, syscall handlers, RPC methods, contracts, or DOS modifications.
- At Stage 5, DOS-specific integration must be delivered as a separate patch or driver. Preserve upstream historical source files and make a backup before any separately approved source edits.

## Corrected deployment architecture

- **BNB Smart Chain is the durable data/anchor layer.** Publish versioned DOS boot artifacts and `.COM` contract artifacts through an on-chain registry/inbox, with content hashes and chunked data. The Worker indexes confirmed BSC transactions/events and replays the logical execution history.
- **Cloudflare Workers hosts the HTTP JSON-RPC and the portable 8086 execution core.** Treat Workers as request-scoped compute, not a persistent machine: load a verified base snapshot, enforce instruction/gas and platform CPU limits, and persist derived results through the state layer.
- **D1 is the proposed durable, rebuildable index/state store; KV is an optional cache only.** KV consistency is not suitable for authoritative nonce/balance updates. A cache miss or corrupt index must be recoverable by replaying confirmed BSC data; D1 checkpoints must be tied to a BSC block/hash.
- **Bots can run the same execution core locally.** A prototype Node SDK, loopback RPC CLI, and Dockerfile are available; today they run only the diagnostic CPU subset and do not provide `eth_call` or BSC synchronization. Keep local and Worker storage/network adapters separate as the state/indexing pipeline is implemented.
- **Fast state sync uses verifiable snapshots.** Publish compressed snapshots through IPFS or BNB Greenfield and anchor their digest, schema/VM version, and BSC checkpoint block/hash on-chain. A new node verifies the bytes, then replays the confirmed BSC tail and handles reorgs; a snapshot without provenance is not trusted.
- **Use calldata/events as the baseline publication route.** Do not rely on blobs as the sole permanent source: first verify BSC support and retention, and keep content hashes plus a durable on-chain copy/commitment. Split large artifacts into bounded chunks and verify the assembled digest; do not assume the complete source tree can fit in one deployment.
- **BSC data availability is not itself DOS execution consensus.** Workers and D1 compute/serve DOS state off-chain. Before implementing transaction RPCs, define the inbox transaction envelope and how logical DOS blocks, transaction hashes, receipts, nonces, and gas map to BSC carrier transactions. The requested EVM JSON-RPC compatibility must be validated against this mapping, not assumed from method names alone.
- Start with HTTP JSON-RPC. Add WebSocket subscriptions only after selecting the Workers-compatible connection and event-delivery model.

## Implementation roadmap

### Current progress

The Stage 2/3 foundation is in place: a 1 MiB real-mode memory buffer with isolated snapshot/fork operations, a DOS `.COM`/PSP loader, bigint gas accounting, a small interpreter for `NOP`, `MOV r16, imm16`, `INT imm8`, and `HLT`, checked U256 and Ethereum Keccak helpers, and an in-memory transactional account/nonce/code/storage manager. The loopback Node diagnostic RPC and Cloudflare Worker adapter expose `bcos_simulateCom` and the read-only methods `eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`, and `eth_getStorageAt`; the Worker reads D1, which currently has no BSC indexer or state writer. Tests cover memory boundaries, snapshot isolation, account rollback/conflicts, gas exhaustion, execution determinism, RPC request limits, and explicit failures for unsupported instructions/interrupts. The full 8086/80286 instruction set, DOS boot, INT 60h services, transaction methods, durable state pipeline, and BSC synchronization are not implemented yet.

### Stage 2 — 8086/80286 emulator and INT 60h

Implement a deterministic 1 MiB real-mode memory model, CPU/register state, cold-boot base snapshot and isolated transaction/call forks in a Workers-compatible execution core. Add instruction and syscall gas accounting, bounds checks, and INT 60h services 01h–0Bh, including nested calls, log capture, rollback, and U256 operations. Add focused tests for snapshot isolation, deterministic execution, gas exhaustion, memory boundaries, syscall behavior, and nested rollback; measure worst-case CPU against Workers limits.

**Exit criteria:** repeatable execution from the same snapshot; transaction-level state/log changes commit only on success; exhausting gas terminates execution and rolls back.

### Stage 3 — state manager and EVM JSON-RPC

Define typed account, BNB balance, nonce, bytecode, and 32-byte storage models. Implement a BSC indexer/inbox adapter and D1-backed derived state with block-hash checkpoints; use KV only as a disposable read cache. Resolve and document the logical-to-carrier transaction mapping before exposing `eth_sendRawTransaction`. Extend the diagnostic Node SDK/loopback RPC and Worker adapter into an indexed, verifiable chain client with snapshot restore/replay for bot deployments.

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
- `npm run rpc` — build and start the diagnostic JSON-RPC server on `127.0.0.1:8545`; it does not implement EVM methods.

The Cloudflare Worker package is in `../worker`. See [`../DEPLOYMENT.md`](../DEPLOYMENT.md) for local Worker testing and the guarded testnet deployment steps.

The in-process SDK is exported as `createDosNode()`:

```ts
import { createDosNode } from "bcos-rpc-node";

const node = createDosNode();
const result = node.simulateCom(Uint8Array.from([0xb8, 0x34, 0x12, 0xf4]));
console.log(result.registers.ax, result.gasUsed);
```

The `bcos-rpc-node` package is prepared for packing, but has not been published to npm. Its current CPU subset is for diagnostics, not bot trading or EVM simulation.

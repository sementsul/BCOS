# BCOS

BCOS is an experimental execution client that runs DOS `.COM` contracts in a deterministic 16-bit x86 environment and exposes an EVM-shaped API.

## Architecture

- BNB Smart Chain is the planned source of confirmed artifact and transaction data.
- Cloudflare Workers is the planned hosted RPC and execution target.
- The TypeScript execution core runs locally under Node.js with an in-process `createDosNode()` SDK and optional loopback RPC/Docker wrapper; the RPC has a limited `eth_call`/`eth_estimateGas` path for stored DOS `.COM` code, not EVM bytecode.
- D1 is planned for rebuildable indexed state; KV is an optional cache, not the authority.
- Fast-start state snapshots may be hosted on IPFS or BNB Greenfield, but must be verified against a BSC-anchored digest and checkpoint before replaying the chain tail.
- Historical MS-DOS sources are intentionally not copied into this repository.

This project is at the early prototype stage. The Node RPC has a disposable in-memory logical chain for local development; it does not anchor those blocks or transactions to BSC. The BSC carrier-envelope mapping, durable account-state checkpoint rules, and complete execution semantics remain to be implemented before the RPC layer can claim EVM compatibility.

## Current implementation

The TypeScript core currently provides isolated 1 MiB real-mode snapshots, a `.COM`/PSP loader, transactional account/storage state, checked U256 helpers, Keccak and secp256k1 recovery, and a deterministic 8086 subset including ModRM data access, arithmetic, shifts, multiply/divide, conditional control flow, far/near calls, segment loads, and metered REP string instructions. The typed INT 60h dispatcher covers syscalls `01h`–`0Bh` with nested state rollback and an in-process SDK simulation path. The local-only JSON-RPC can decode and execute signed Legacy/EIP-1559 transfers and `.COM` deployment/calls, then returns receipts and synthetic single-transaction logical blocks; it does not connect to BSC or persist state. The Worker indexes confirmed `DosInbox` events into D1 with checkpoint-based reorg recovery and can validate queried signed envelopes, but does not derive account state or execute transactions. The npm package metadata and Dockerfile are prepared; the package and any container image have not been published. This is not a complete 8086/80286 emulator, DOS boot process, BSC execution client, or EVM-compatible node.

## Development

```powershell
cd node
npm ci
npm run build
npm run typecheck
npm test
npm run rpc
```

## Runnable local prototype

For a one-command dependency setup:

```powershell
npm run setup
```

Run all Node, Worker, and BSC inbox tests:

```powershell
npm run validate
```

Start the loopback RPC:

```powershell
.\scripts\run-local.ps1
```

Or use Docker Compose:

```powershell
docker compose up --build
```

The RPC listens only on `127.0.0.1:8545` from the host and uses an ephemeral in-memory chain. It is suitable for local COM/RPC development, not BSC consensus or production bot trading.

See [`node/README.md`](node/README.md) for source-audit findings, architecture constraints, and the staged roadmap.
See [`DEPLOYMENT.md`](DEPLOYMENT.md) for BSC Testnet inbox deployment and current RPC limitations.

## Machine-readable surface

- [`AGENTS.md`](AGENTS.md) — operating instructions for coding agents and bots.
- [`llms.txt`](llms.txt) — short protocol index.
- [`COM_ABI.md`](COM_ABI.md) — the DOS `.COM` contract ABI and syscall table.
- [`spec/abi.json`](spec/abi.json) — `DosInbox` ABI.
- [`spec/envelope.schema.json`](spec/envelope.schema.json) — signed envelope schema.
- [`spec/bridge-message.schema.json`](spec/bridge-message.schema.json) — bridge message schema.
- [`spec/eip155-8086.json`](spec/eip155-8086.json) — chain-list entry template.
- [`examples/counter-com/`](examples/counter-com/) — assembler source and a compiled `.COM`.
- [`examples/arb-bot/`](examples/arb-bot/) — reference bot that reads pool reserves over RPC.

## Launch documents

- [`LAUNCH_PLAN.md`](LAUNCH_PLAN.md) — honest status of the four launch goals.
- [`LAUNCH_RUNBOOK.md`](LAUNCH_RUNBOOK.md) — the exact sequence from this
  repository to a funded network, with abort conditions.
- [`THREAT_MODEL.md`](THREAT_MODEL.md) — trust boundaries and audit readiness.
- [`operator/`](operator/) — how a third party runs an RPC endpoint.

Deterministic `.COM` runner (JSON in, JSON out):

```powershell
cd emulator8086
npm run build
node scripts/run-com.mjs --bin ..\examples\counter-com\counter.com --input 0xdeadbeef --steps 50000
```

Local MCP server for agents (`simulate_com_tx`, `diagnose_dos_image`):

```powershell
cd emulator8086
'{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | node scripts/mcp-server.mjs
```

# BCOS

BCOS is an experimental execution client that runs DOS `.COM` contracts in a deterministic 16-bit x86 environment and exposes an EVM-shaped API.

## Architecture

- BNB Smart Chain is the planned source of confirmed artifact and transaction data.
- Cloudflare Workers is the planned hosted RPC and execution target.
- The TypeScript execution core runs locally under Node.js with an in-process `createDosNode()` SDK and optional loopback RPC/Docker wrapper; the current simulation is a diagnostic CPU subset, not local `eth_call`.
- D1 is planned for rebuildable indexed state; KV is an optional cache, not the authority.
- Fast-start state snapshots may be hosted on IPFS or BNB Greenfield, but must be verified against a BSC-anchored digest and checkpoint before replaying the chain tail.
- Historical MS-DOS sources are intentionally not copied into this repository.

This project is at the early prototype stage. BSC transaction envelopes, logical block/receipt mapping, a confirmed-event indexer, and state checkpoint rules still need to be specified before the RPC layer can claim EVM compatibility.

## Current implementation

The TypeScript core currently provides isolated 1 MiB real-mode memory snapshots/forks, a DOS `.COM`/PSP loader, an in-memory transactional account/storage manager, checked U256 helpers, Ethereum Keccak hashing, gas-limit accounting, and a small deterministic CPU instruction subset (`NOP`, `MOV r16, imm16`, `INT imm8`, `HLT`). It includes a local in-process `createDosNode()` SDK, a loopback-only Node diagnostic RPC, and a Cloudflare Worker adapter exposing limited simulation and read methods. The Worker reads D1, but no indexer currently populates it. The npm package metadata and Dockerfile are prepared; the package and any container image have not been published. This is not yet a complete 8086/80286 emulator, DOS boot process, transaction RPC, or EVM-compatible node.

## Development

```powershell
cd node
npm ci
npm run build
npm run typecheck
npm test
npm run rpc
```

See [`node/README.md`](node/README.md) for source-audit findings, architecture constraints, and the staged roadmap.
See [`DEPLOYMENT.md`](DEPLOYMENT.md) for BSC Testnet inbox deployment and current RPC limitations.

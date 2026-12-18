# BCOS

BCOS is an experimental execution client that runs DOS `.COM` contracts in a deterministic 16-bit x86 environment and exposes an EVM-shaped API.

## Architecture

- BNB Smart Chain is the planned source of confirmed artifact and transaction data.
- Cloudflare Workers is the planned hosted RPC and execution target.
- The TypeScript execution core is designed to run locally under Node.js 18/20 as an SDK for bots, with a future in-process API and optional loopback RPC/Docker wrapper so local `eth_call` does not need to cross the network.
- D1 is planned for rebuildable indexed state; KV is an optional cache, not the authority.
- Fast-start state snapshots may be hosted on IPFS or BNB Greenfield, but must be verified against a BSC-anchored digest and checkpoint before replaying the chain tail.
- Historical MS-DOS sources are intentionally not copied into this repository.

This project is at the early prototype stage. BSC transaction envelopes, logical block/receipt mapping, and state checkpoint rules still need to be specified before the RPC layer can claim EVM compatibility.

## Current implementation

The TypeScript core currently provides isolated 1 MiB real-mode memory snapshots/forks, 20-bit segment:offset address conversion, gas-limit accounting, and a deliberately small deterministic CPU instruction subset (`NOP`, `MOV r16, imm16`, `INT imm8`, `HLT`). It is not yet a complete 8086/80286 emulator, DOS boot process, or RPC node.

## Development

```powershell
cd node
npm ci
npm run build
npm run typecheck
npm test
```

See [`node/README.md`](node/README.md) for source-audit findings, architecture constraints, and the staged roadmap.

# BCOS

BCOS is an experimental execution client that runs DOS `.COM` contracts in a deterministic 16-bit x86 environment and exposes an EVM-shaped API.

## Architecture

- BNB Smart Chain is the planned source of confirmed artifact and transaction data.
- Cloudflare Workers is the planned hosted RPC and execution target.
- The TypeScript execution core is designed to run locally under Node.js 18/20 as an SDK for bots, without requiring a remote `eth_call` for local simulation.
- D1 is planned for rebuildable indexed state; KV is an optional cache, not the authority.
- Historical MS-DOS sources are intentionally not copied into this repository.

This project is at the early prototype stage. BSC transaction envelopes, logical block/receipt mapping, and state checkpoint rules still need to be specified before the RPC layer can claim EVM compatibility.

## Current implementation

The TypeScript core currently provides an isolated 1 MiB real-mode memory snapshot/fork primitive, 20-bit segment:offset address conversion, and gas-limit accounting with an explicit out-of-gas error. It is not yet a complete 8086/80286 emulator, DOS boot process, or RPC node.

## Development

```powershell
cd node
npm ci
npm run build
npm run typecheck
npm test
```

See [`node/README.md`](node/README.md) for source-audit findings, architecture constraints, and the staged roadmap.

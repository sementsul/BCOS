# BCOS local runnable prototype

## Requirements

- Windows 10/11
- Node.js 22.19 or newer
- npm
- Docker Desktop (optional)
- FASM (optional, for rebuilding `.COM` and `.SYS` artifacts)

## 1. Install dependencies

From the repository root:

```powershell
npm run setup
```

This installs `node`, `chain`, and `worker` dependencies.

## 2. Validate

```powershell
npm run validate
```

This runs:

- 71 Node execution/RPC tests
- 10 Worker and D1 replay tests
- 4 Hardhat inbox tests
- the Wrangler Worker bundle dry-run

## 3. Start the local RPC

```powershell
.\scripts\run-local.ps1
```

By default it listens at `http://127.0.0.1:8545/` with chain ID `32902`.

Configure an optional genesis account:

```powershell
$env:BCOS_GENESIS_ALLOCATIONS = '{"0x1111111111111111111111111111111111111111":"1000000000000000000"}'
.\scripts\run-local.ps1
```

Verify it:

```powershell
$body = '{"jsonrpc":"2.0","id":1,"method":"bcos_simulateCom","params":{"code":"0xb83412f4","gasLimit":"0x2"}}'
Invoke-RestMethod -Uri "http://127.0.0.1:8545/" -Method Post -ContentType "application/json" -Body $body
```

## 4. Start the Cloudflare Worker locally

```powershell
cd worker
npx wrangler d1 migrations apply bcos-state --local
npm run dev -- --port 8787
```

Use another PowerShell window:

```powershell
$body = '{"jsonrpc":"2.0","id":1,"method":"web3_clientVersion","params":[]}'
Invoke-RestMethod -Uri "http://127.0.0.1:8787/" -Method Post -ContentType "application/json" -Body $body
```

## 5. Docker

```powershell
docker compose up --build
```

Docker publishes the RPC only on the host loopback interface.
Docker Desktop is optional. If the `docker` command is not installed or is unavailable on this host, run the Node RPC directly as described in section 3.

## 6. The live endpoint of chain 32902

| Item | Value |
|---|---|
| RPC | `https://8086.sementsulms.workers.dev` |
| WebSocket | `wss://8086.sementsulms.workers.dev/ws` |
| Chain ID | `32902` (`0x8086`) |
| Native asset | BNB |

The endpoint serves the derived state of the logical chain, including
`eth_call`, `eth_getLogs`, `eth_getBlockByNumber`, `eth_getBlockByHash`,
`eth_sendRawTransaction` for signed envelopes of chain 32902, and WebSocket
`eth_subscribe` (`newHeads`, `logs`). A signed envelope submitted with
`eth_sendRawTransaction` is queued in D1; the relayer
`chain/scripts/relay-raw-transactions.mjs` publishes it through
`DosInbox.submitTransaction` on BSC, and the indexer derives the logical
block after the carrier is finalized.

## Known limitations

- State is ephemeral for the local RPC.
- `.COM` execution is a limited 8086 subset.
- The local chain is not BSC and uses synthetic blocks/fees.
- Worker inbox indexing and derived replay are prototypes, not consensus; the
  WebSocket hub polls the derived state and does not push a block until the
  carrier is finalized and the indexer has derived it.
- The generic DEX contracts do not implement a complete swap/liquidity protocol.
- Engine API is an integration boundary, not a production op-node client.
- No private key or RPC credential is required for local tests.

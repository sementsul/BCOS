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

The TypeScript core currently provides isolated 1 MiB real-mode snapshots, a `.COM`/PSP loader, transactional account/storage state, checked U256 helpers, Keccak and secp256k1 recovery, and a deterministic 8086 subset including ModRM data access, arithmetic, shifts, multiply/divide, conditional control flow, far/near calls, segment loads, and metered REP string instructions. The typed INT 60h dispatcher covers syscalls `01h`–`0Bh`, the chain-ID word `0Ch` and the accounting of the exchange `0Dh`, with nested state rollback and an in-process SDK simulation path. The local-only JSON-RPC can decode and execute signed Legacy/EIP-1559 transfers and `.COM` deployment/calls, then returns receipts and synthetic single-transaction logical blocks; it does not connect to BSC or persist state. The Worker indexes confirmed `DosInbox` events into D1 with checkpoint-based reorg recovery, derives account state and executes the replayed envelopes, serves the logical chain over HTTP and WebSocket, and accepts signed envelopes with `eth_sendRawTransaction` into a queue that a relayer drains into the inbox. The npm package metadata and Dockerfile are prepared; the package and any container image have not been published. This is not a complete 8086/80286 emulator, DOS boot process, BSC execution client, or EVM-compatible node.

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

## The pool

The exchange of chain 32902 is live on the public endpoint
`https://8086.sementsulms.workers.dev` ✓. The balances, the allowances, the
reserves and the shares live in the state of the chain; the two programs are
the doors to that accounting, through `INT 60h` with `AH=0Dh` ✓.

| Contract | Address |
| --- | --- |
| `USDT.COM` | `0x2d18185df25D7C429127e8Fa45169298aAD09DD2` |
| `POOL.COM` | `0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295` |
| `ROUTER.COM` | `0x9CbeAc5c9ABABE037CCaa0e6Be8E532A88297384` |
| Pair | BNB and USDT, 0.059996412809078469 BNB and 16.676004168751042188 USDT |

The numbers below were measured against the public endpoint with
[`chain/scripts/dex-benchmark.mjs`](chain/scripts/dex-benchmark.mjs) ✓:

| Measurement | Value |
| --- | --- |
| `USDT.COM`, bytes | 318 |
| `POOL.COM`, bytes | 327 |
| `ROUTER.COM`, bytes | 77 |
| `getReserves()`, gas | 23,192 |
| `balanceOf(address)`, gas | 21,519 |
| `swapExactBnbForUsdt(uint256)`, gas | 23,354 |
| `swapExactUsdtForBnb(uint256)`, gas | 23,386 |
| A swap at the 2 gwei of the logical chain, BNB | 0.000046708 |

A swap of a Solidity pair costs about 120 thousand gas, so the program is
five times cheaper to run; on a settlement chain with a low gas price the
difference in money is small, and the real gain is that the execution is
counted in instructions and always the same ✓.

A bot reads the pool with the standard calls of a pool: `getReserves()`,
`balanceOf(address)` and `totalSupply()` ✓, and it follows the events
`Swap` and `Sync` ✓ with `eth_getLogs` ✓. The events use the canonical
Uniswap-V2 signatures (`Swap(address,uint256,uint256,uint256,uint256,address)`,
`Sync(uint112,uint112)`, `Mint(address,uint256,uint256)`,
`Burn(address,uint256,uint256,address)`), so a bot that reads a Solidity pair
reads this pair without a special case.

`POOL.COM` swaps the native asset for the token (`swapExactBnbForUsdt`);
`ROUTER.COM` is the other direction, `swapExactUsdtForBnb(uint256)`, which
sells the token into the pair and takes the native asset out. The pair is
created from the creator's nonce, and the router is a separate contract at
nonce 8, so the pair keeps its address and its history.

`MULTICALL.COM` at `0x6ec161aC42cb219dA0870E949CaE9a2302CbDE50` answers the
`aggregate3((address,bool,bytes)[])` call of Multicall3 (selector
`0x82ad56cb`, `allowFailure` honoured, up to 24 calls and 1024 bytes of
answer per call), so a bot can batch reads into one call. It has its own
address rather than the canonical `0xcA11bde05977b3631167028862bE2a173976CA11`,
and it does not implement the older `aggregate((address,bytes)[])` call.

The endpoint also speaks WebSocket at `wss://8086.sementsulms.workers.dev/ws`
with `eth_subscribe` for `newHeads` and `logs`, and it answers
`eth_sendRawTransaction` with the hash of a signed envelope of chain 32902,
queueing it for the relayer
[`chain/scripts/relay-raw-transactions.mjs`](chain/scripts/relay-raw-transactions.mjs).

```javascript
// Twenty lines: read the reserves of the pool of chain 32902.
const RPC = "https://8086.sementsulms.workers.dev";
const POOL = "0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295";
const call = async (data) => (await (await fetch(RPC, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: POOL, data }, "latest"] }),
})).json()).result;
const reserves = await call("0x0902f1ac");          // getReserves()
const [bnb, usdt] = [0, 1].map((i) => BigInt(reserves.slice(2 + i * 64, 66 + i * 64)));
console.log("BNB", bnb, "USDT", usdt);
```

## Machine-readable surface

- [`AGENTS.md`](AGENTS.md) — operating instructions for coding agents and bots.
- [`llms.txt`](llms.txt) — short protocol index.
- [`COM_ABI.md`](COM_ABI.md) — the DOS `.COM` contract ABI and syscall table.
- [`spec/abi.json`](spec/abi.json) — `DosInbox` ABI.
- [`spec/envelope.schema.json`](spec/envelope.schema.json) — signed envelope schema.
- [`spec/bridge-message.schema.json`](spec/bridge-message.schema.json) — bridge message schema.
- [`spec/eip155-32902.json`](spec/eip155-32902.json) — chain-list entry template.
- [`deployments/chain.json`](deployments/chain.json) — the chain-list entry of the live network.
- [`deployments/deployments.json`](deployments/deployments.json) — the contracts of the live network with their blocks.
- [`examples/counter-com/`](examples/counter-com/) — assembler source and a compiled `.COM`.
- [`examples/arb-bot/`](examples/arb-bot/) — reference bot that reads pool reserves over RPC.
- [`examples/viem-chain.mjs`](examples/viem-chain.mjs) — the `bcos` chain definition for viem and wagmi.
- [`examples/raw-swap.mjs`](examples/raw-swap.mjs) — both swap directions quoted and estimated from the live endpoint in twenty lines.
- [`examples/send-swap.mjs`](examples/send-swap.mjs) — signs a swap in a wallet and submits it through `eth_sendRawTransaction`.
- [`chain/scripts/relay-raw-transactions.mjs`](chain/scripts/relay-raw-transactions.mjs) — the relayer that drains the queue of `eth_sendRawTransaction` into the BSC inbox.
- [`chain/scripts/publish-router-mainnet.mjs`](chain/scripts/publish-router-mainnet.mjs) — publishes `ROUTER@1.0.0` and deploys `ROUTER.COM`.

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

## Writing a DOS contract

The contracts of the logical chain are DOS .COM programs. Every one of
them includes contracts/bridge-com/bcos.inc, which holds the fixed
addresses of the system area and the macros for the calls, so that a
contract never has to remember a register number or an offset:

| Macro | What it does |
|---|---|
| BCOS_READ_CTX | reads the execution context into the system area |
| BCOS_READ_CALLDATA buffer, limit | copies the calldata into a buffer, the length ends in AX |
| BCOS_CHECK_LENGTH actual, expected | fails unless the length is the expected one |
| BCOS_CHECK_VALUE | fails when the call carries no value |
| BCOS_HASH input, length, output | writes the Keccak-256 hash of a string |
| BCOS_EMIT_LOG topics, data, length | emits an event |
| BCOS_REVERT | leaves the program |

contracts/bridge-com/TEMPLATE.asm is the skeleton of a contract, and
contracts/bridge-com/README.md describes the three traps of a COM file that
every contract has to know: the file offset and the address are not the same
number, a plain 8086 has no near conditional jump, and it has no double word
form either.

# Deployment and RPC status

## Important status

This repository is an early prototype, not a complete BCOS blockchain or production RPC. The BSC data inbox publishes artifact chunks, transaction envelopes, and snapshot anchors. The Worker has a scheduled event indexer and D1 stores confirmed events with checkpoint-based reorg recovery. It can verify signed envelope queries and derive limited native-transfer replay state, but it is not BSC consensus. The Node RPC has a separate ephemeral local execution model; its synthetic blocks are not BSC blocks.

BNB Smart Chain is an existing network; this project deploys a BCOS inbox contract to it. Do not deploy to mainnet or publish proprietary data until the complete protocol, costs, and retention requirements have been reviewed. The steps below deploy only to BSC Testnet.

## Requirements

- Windows 10/11 with Node.js 22.19 or newer and npm for current Wrangler tooling and recommended local development. The execution package retains Node.js 18/20 compatibility. The Hardhat tests use a local EVM.
- Git and an RPC URL for BSC Testnet. The public default in `hardhat.config.cjs` is rate-limited; prefer a provider endpoint you control.
- A new, disposable wallet funded only with BSC Testnet BNB. Never use a mainnet wallet key for testnet work and never commit a private key.

## Compile and test the inbox

```powershell
cd chain
npm ci
npm test
```

The tests use Hardhat's local EVM; they do not send transactions to BSC.

The current chain-tool lockfile reports 21 npm audit advisories (6 high) in development dependencies. The automatic fixes offered include major toolchain changes; they have not been applied without migration testing. Keep deployment testnet-only until the Hardhat/ethers toolchain has been upgraded and reviewed.

## Deploy `DosInbox` to BSC Testnet

In the same PowerShell window, set a testnet RPC URL and the disposable wallet key. Do not put the key in this repository or paste it into chat:

```powershell
$env:BSC_TESTNET_RPC_URL = "https://your-bsc-testnet-rpc"
$env:DEPLOYER_PRIVATE_KEY = "0x<testnet-wallet-private-key>"
npm run deploy:testnet
```

The deploy script checks that the active chain ID is `97` before broadcasting. Save the printed contract address, deployment transaction hash, and deployment block number. Verify the address and transaction with a BSC Testnet block explorer before using the inbox.

## Publish an artifact to the testnet inbox

The publisher reads a local file, computes its Keccak-256 digest, splits it into 12,000-byte chunks, and waits for each BSC transaction receipt. Each chunk is public and irreversible once confirmed; publishing large DOS source trees can be expensive.

```powershell
$env:DOS_INBOX_ADDRESS = "0x<deployed-DosInbox-address>"
$env:DOS_ARTIFACT_PATH = "C:\path\to\artifact.bin"
$env:DOS_ARTIFACT_NAME = "msdos-boot-image"
$env:DOS_ARTIFACT_VERSION = "4.0.0"
npm run publish:artifact:testnet
```

The output includes the artifact ID and complete-file digest. Indexers must collect every `ArtifactChunk` event for that ID, require consistent chunk count/digest, order by chunk index, and verify `keccak256(reassembledBytes)` before using the file. The contract does not authenticate publishers or prevent duplicate chunks; consumers must reject incomplete or conflicting manifests.

`DosInbox.submitTransaction()` currently records an opaque envelope and its hash. It does not validate signatures or execute the transaction. `anchorSnapshot()` verifies a recent BSC checkpoint block hash and emits a snapshot URI and metadata, but snapshot creation, retrieval, and restore are not implemented.

The current transaction envelope is the exact byte string of a chain-protected Legacy or EIP-1559 BCOS transaction; `logicalTransactionHash` is `keccak256(envelope)`. The `sender` indexed in `DosTransaction` is the BSC carrier submitter (`msg.sender`), not the logical BCOS signer recovered from the envelope. Confirmed events are indexed in BSC block/log order. This defines data publication and inspection only: duplicate-carrier policy and the mapping from event order to BCOS nonces, logical blocks, receipts, and gas accounting are not implemented.

## Retrieve and execute a deployed BCOS artifact

After all `ArtifactChunk` events are indexed, the Worker can reconstruct the artifact:

```powershell
$body = '{"jsonrpc":"2.0","id":1,"method":"bcos_getVerifiedArtifact","params":{"artifactId":"0x<artifact-id>"}}'
Invoke-RestMethod -Uri "https://<worker>.workers.dev/" -Method Post -ContentType "application/json" -Body $body
```

The response is returned only after the chunk indexes, chunk count, manifest hash, and complete-file Keccak-256 are all consistent. Missing, duplicate, conflicting, or truncated chunks are rejected.

For a verified `.COM` artifact, execute it in the Worker CPU subset:

```powershell
$body = '{"jsonrpc":"2.0","id":2,"method":"bcos_executeArtifact","params":{"artifactId":"0x<artifact-id>","gasLimit":"0x186a0","instructionLimit":100000}}'
Invoke-RestMethod -Uri "https://<worker>.workers.dev/" -Method Post -ContentType "application/json" -Body $body
```

This is portable `.COM` execution, not a DOS boot, and it does not execute arbitrary `.SYS`, `.EXE`, or OS image payloads. The Worker currently uses a bounded subset of 8086 instructions and INT 60h services.

## RPC

The repository includes a limited local Node chain simulator and a hosted Worker RPC; neither is an EVM-compatible or production chain RPC. Node accepts chain-protected Legacy/EIP-1559 transactions on an ephemeral local chain, supports native transfers and `.COM` deployment/calls, and returns synthetic blocks, receipts, logs, and fee history. It defaults to chain ID 32902, keeps state only in memory, and does not broadcast to BSC. The Worker exposes the derived state of the logical chain: the standard account reads, `eth_call` and `eth_estimateGas` for `.COM` contracts, `eth_getLogs`, `eth_getBlockByNumber`, `eth_getBlockByHash`, derived receipts and transactions, `bcos_simulateCom`, inbox-event paging and signed-envelope inspection. It accepts signed envelopes of chain 32902 with `eth_sendRawTransaction` into a queue in D1; the relayer `chain/scripts/relay-raw-transactions.mjs` publishes the queued envelopes through `DosInbox.submitTransaction` on BSC, and the indexer derives the logical block after the carrier is finalized. `wss://<worker>/ws` serves `eth_subscribe` for `newHeads` and `logs`. The scheduled indexer verifies envelope Keccak hashes, indexes confirmed events after a confirmation delay, derives the replay subset it implements (native transfers, `.COM` deployment and calls, the exchange), and rewinds derived/indexed data to a stored checkpoint if its canonical block hash changes. The execution core is a bounded 8086 subset; it does not implement the full EVM or the full DOS. Treat the endpoint as an experimental chain, not a production network.
Configure `BSC_CHAIN_ID` for the carrier network and `BCOS_LOGICAL_CHAIN_ID` for the signed BCOS transactions; they are independent IDs. `bcos_getDecodedTransaction` takes `{ "hash": "0x<logical-transaction-hash>" }`, returns `null` before that envelope has been indexed, and only returns decoded details when the embedded signature and logical chain ID validate. This is inspection only: it does not mean the transaction has executed or changed D1 balances.

Start the local diagnostic server in a separate PowerShell window:

```powershell
cd node
npm ci
$env:BCOS_RPC_HOST = "127.0.0.1"
$env:BCOS_RPC_PORT = "8545"
$env:BCOS_CHAIN_ID = "32902"
$env:BCOS_ENGINE_JWT_SECRET = "replace-with-a-random-secret-at-least-32-characters"
$env:BCOS_GENESIS_ALLOCATIONS = '{"0x<local-account-address>":"1000000000000000000"}'
npm run rpc
```

`BCOS_GENESIS_ALLOCATIONS` is an optional JSON object mapping addresses to initial wei balances (canonical decimal or `0x` strings). This creates test-only balances in the in-memory local chain; they are not real BNB and disappear when the process exits. Use the same `BCOS_CHAIN_ID` in the wallet/bot.

In another window, verify it using a tiny `.COM` byte sequence (`MOV AX,1234h; HLT`):

```powershell
$body = '{"jsonrpc":"2.0","id":1,"method":"bcos_simulateCom","params":{"code":"0xb83412f4","gasLimit":"0x2"}}'
Invoke-RestMethod -Uri "http://127.0.0.1:8545/" -Method Post -ContentType "application/json" -Body $body
```

The Node server binds only to `127.0.0.1` or `::1` by default, limits request bodies/batch sizes, and reports unsupported opcodes rather than silently emulating them. The in-process SDK is exported as `createDosNode()` from the `bcos-rpc-node` package; the package is not yet published on npm. The local RPC supports signed transaction submission, receipts/log queries, and `eth_call`/`eth_estimateGas` for stored DOS `.COM` programs, with nested calls and rollback. Its custom instruction/syscall gas is not EVM gas, and it does not execute EVM bytecode or synchronize with BSC.

To run the diagnostic server in Docker, build from the repository root and publish only to the host loopback interface:

```powershell
docker build -f node/Dockerfile -t bcos-rpc-node .
docker run --rm -p 127.0.0.1:8545:8545 bcos-rpc-node
```

Do not use Docker host networking or change the port binding to `0.0.0.0`; the container has an explicit non-loopback bind to support port forwarding, while Docker's host-side binding keeps this prototype private.

## Run the Cloudflare Worker locally

The local Worker uses Wrangler's simulated D1 database. It does not need a Cloudflare account or contact BSC:

```powershell
cd node
npm ci
npm run build
cd ..\worker
npm ci
npm run typecheck
npm test
npx wrangler d1 migrations apply bcos-state --local
npm run dev -- --port 8787
```

If npm reports that the `esbuild` or `workerd` install scripts are awaiting approval, run `npm install-scripts approve esbuild workerd` in `worker` and then start Wrangler again. Workerd's local simulator requires a CPU supported by its bundled Windows runtime; the RPC handler's direct unit tests do not require Workerd. Verify the endpoint from another PowerShell window:

```powershell
$body = '{"jsonrpc":"2.0","id":1,"method":"web3_clientVersion","params":[]}'
Invoke-RestMethod -Uri "http://127.0.0.1:8787/" -Method Post -ContentType "application/json" -Body $body
```

## Deploy the Worker and D1 to Cloudflare

This deploys the diagnostic adapter and its inbox-event indexer. Account reads remain zero/empty until a separate execution/state indexer is implemented; the event indexer does not accept RPC transactions.

1. Install the Worker dependencies and authenticate with Wrangler:

   ```powershell
   cd node
   npm ci
   npm run build
   cd ..\worker
   npm ci
   npx wrangler login
   ```

2. Create the production D1 database:

   ```powershell
   npx wrangler d1 create bcos-state
   ```

   Copy the returned UUID into `database_id` in `worker/wrangler.toml`, replacing the all-zero placeholder. Do not commit credentials; Wrangler manages its own login.

3. Configure the inbox and BSC connection before deploying:

   - In `worker/wrangler.toml`, set `DOS_INBOX_ADDRESS` to the verified testnet contract and `BSC_START_BLOCK` to the deployment block printed by the deploy script. Keep `BSC_CHAIN_ID` at `97` for testnet.
   - Store the provider URL as a Worker secret so API keys are not committed:

     ```powershell
     npx wrangler secret put BSC_RPC_URL
     ```

     Enter an HTTPS BSC Testnet RPC URL when Wrangler prompts. Set `BSC_CONFIRMATIONS` and `BSC_MAX_BLOCKS_PER_SYNC` conservatively for the chosen provider. The indexer processes at most 500 matching logs per D1 batch and retains 128 checkpoints for automatic reorg recovery; deeper reorgs stop indexing for operator review.

4. Apply the schema and deploy:

   ```powershell
   npx wrangler d1 migrations apply bcos-state --remote
   npm run deploy
   ```

   Wrangler prints the public Worker URL. Test it using the `web3_clientVersion` request above, replacing the local URL with the printed HTTPS URL. Cloud deployment and D1 costs/limits are governed by the selected Cloudflare account.

Do not treat this deployment as a production bot RPC. The Worker does not implement `eth_call`, `eth_sendRawTransaction`, transaction signatures, block/receipt queries, account-state synchronization, or a DEX. The separate local Node prototype supports only the limited DOS execution model described above. No mainnet deployment or artifact publication is performed by these steps.

No RPC credentials, wallet keys, or production endpoints should be committed.

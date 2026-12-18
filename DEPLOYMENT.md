# Deployment and RPC status

## Important status

This repository is an early prototype, not a complete BCOS blockchain or production RPC. The implemented BSC component is a data inbox contract that publishes artifact chunks, transaction envelopes, and snapshot anchors. The current emulator only executes a small instruction subset. The Worker RPC entrypoint and D1 schema exist, but there is no BSC event indexer, D1 state writer, transaction verifier/executor, DEX, or complete 8086/DOS runtime yet.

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

The deploy script checks that the active chain ID is `97` before broadcasting. Save the printed contract address and deployment transaction hash. Verify the address and transaction with a BSC Testnet block explorer before using the inbox.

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

## RPC

The repository includes runnable **diagnostic JSON-RPC endpoints**, not an EVM-compatible chain RPC. Both Node and Worker expose `web3_clientVersion`, the custom `bcos_simulateCom` method, and `eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`, and `eth_getStorageAt`. Node reads injected in-memory state; the Worker reads D1. The Worker executes only the current CPU subset and has no transaction submission, block/receipt model, D1 writer, BSC synchronization, or historical block state. Do not point MetaMask or production bots at these endpoints.

Start the local diagnostic server in a separate PowerShell window:

```powershell
cd node
npm ci
$env:BCOS_RPC_HOST = "127.0.0.1"
$env:BCOS_RPC_PORT = "8545"
npm run rpc
```

In another window, verify it using a tiny `.COM` byte sequence (`MOV AX,1234h; HLT`):

```powershell
$body = '{"jsonrpc":"2.0","id":1,"method":"bcos_simulateCom","params":{"code":"0xb83412f4","gasLimit":"0x2"}}'
Invoke-RestMethod -Uri "http://127.0.0.1:8545/" -Method Post -ContentType "application/json" -Body $body
```

The Node server binds only to `127.0.0.1` or `::1` by default, limits request bodies/batch sizes, and reports unsupported opcodes rather than silently emulating them. The in-process SDK is exported as `createDosNode()` from the `bcos-rpc-node` package; the package is not yet published on npm. Its `simulateCom()` method is diagnostic and not an `eth_call` substitute.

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

This deploys the current diagnostic adapter only. It will return zero/empty account data until a separately implemented indexer writes D1; it is not synchronized with BSC and does not accept transactions.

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

3. Apply the schema and deploy:

   ```powershell
   npx wrangler d1 migrations apply bcos-state --remote
   npm run deploy
   ```

   Wrangler prints the public Worker URL. Test it using the `web3_clientVersion` request above, replacing the local URL with the printed HTTPS URL. Cloud deployment and D1 costs/limits are governed by the selected Cloudflare account.

Do not treat this deployment as a production bot RPC. It currently does not implement `eth_call`, `eth_sendRawTransaction`, transaction signatures, block/receipt queries, BSC synchronization, reorg handling, or a DEX. No mainnet deployment or artifact publication is performed by these steps.

No RPC credentials, wallet keys, or production endpoints should be committed.

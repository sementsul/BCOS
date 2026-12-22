# Launch runbook — from prepared code to a funded network

This is the exact sequence to follow when funding is approved. Every step
names the command, the expected observable result and the abort condition.
Nothing here should be run against a production network before the
verification checklist at the end is green.

## 0. Pre-flight (no funds needed)

```powershell
cd bcos-repo
.\scripts\setup.ps1
npm run validate
```

Expected: emulator 81/81, node 88/88, worker 15/15, chain 27/27.
Abort if anything fails.

## 1. Decide the two trust parameters before deploying anything

These are decisions, not defaults, and they must be written down:

1. **The validator set.** The bridge needs M-of-N validator public keys.
   Starting point: N=3, M=2, with the keys generated offline from one secret
   seed. The seed never goes on chain and never goes into a transaction.
2. **The finality depth.** `finalityConfirmations` is how many blocks deep on
   the destination chain an anchored source checkpoint must be before a
   release is allowed. Starting point: 15 on BSC (≈ 1 minute), 30 on Base.
   Raising it costs latency and lowers the reorganization risk.

Record both in `docs/launch-parameters.md` before step 2.

## 2. Deploy the contracts to BSC testnet

### 2a. Generate the key set

```bash
node chain/scripts/generate-keys.cjs --out "C:\path\outside\the\repository\testnet-keys"
```

This creates one deployer key and the validator committee (three keys by
default, threshold two). The file is written outside the repository on
purpose: a secret key must never reach version control.

### 2b. Fund the deployer

The deployer address is printed by the previous step. Get testnet BNB for it
from the official faucet (`https://www.bnbchain.org/en/testnet-faucet`) and
wait for the balance to show up.

### 2c. Run the whole publication in one command

```powershell
cd chain
$env:DOS_TESTNET_KEYS = "C:\path\outside\the\repository\testnet-keys\testnet-keys.json"
$env:DOS_TESTNET_ARTIFACT = "C:\path\to\msdos4-144.img"
$env:DOS_TESTNET_MANIFEST = "..\build-work\manifest.json"
$env:DOS_TESTNET_NETWORK = "bscTestnet"
npx hardhat run scripts/publish-testnet.cjs --network bscTestnet
```

The command deploys `DosInbox`, `NetworkManifest` and `BcosBridge` (with a
mock token), publishes the base image in 123 chunks, publishes the manifest
with the licence notice and reads the result back from the chain. It stops
before the first transaction when the deployer has no balance.

Hardhat 2 does not forward extra arguments to a script, so the parameters
arrive through the environment variables above.

### 2d. Deploy step by step

```bash
cd chain
npm ci
$env:DEPLOYER_PRIVATE_KEY = "<testnet deployer key>"
$env:BCOS_LOGICAL_CHAIN_ID = "32902"

# The bridge is deployed only when the validator committee and the tokens are
# known. Only public validator keys go on chain; the secret seed never does.
$env:BRIDGE_VALIDATORS = "0x<validator1>,0x<validator2>,0x<validator3>"
$env:BRIDGE_THRESHOLD = "2"
$env:BRIDGE_LOCAL_TOKEN = "0x<local token address>"
$env:BRIDGE_REMOTE_TOKEN = "0x<token address on chain 32902>"
$env:BRIDGE_LOCAL_CHAIN_ID = "97"
$env:BRIDGE_REMOTE_CHAIN_ID = "32902"
$env:BRIDGE_FINALITY_CONFIRMATIONS = "15"

npx hardhat run scripts/deploy.cjs --network bscTestnet
```

The deploy script prints the addresses of `DosInbox`, `BcosBridge` and
`NetworkManifest`. Save them; every later step needs them.

`BRIDGE_LOCAL_TOKEN = "auto"` deploys a `MockToken` for local rehearsals; on
testnet set the real token address, and set `BRIDGE_REMOTE_TOKEN` to the
address of the same token on chain 32902. The two chains must not use the same
chain ID, and the bridge refuses to deploy otherwise.

Abort if the deployment reports a different chain ID than 97.

## 3. Publish the DOS base image and the network manifest

The "system image" is published as a content-addressed artifact, in bounded
chunks, through `DosInbox.publishArtifact`. The manifest is the commitment
that says which image and which `.COM` contracts belong together.

### 3a. Publish the image

`msdos4-144.img` is 1,474,560 bytes. With the contract's 12,000-byte chunk limit
that is **123 chunks**, well under the 4,096 chunk cap, so it fits in one
artifact.

```bash
$env:DOS_INBOX_ADDRESS = "<DosInbox address>"
$env:DOS_ARTIFACT_PATH = "C:\path\to\msdos4-144.img"
$env:DOS_ARTIFACT_NAME = "msdos4"
$env:DOS_ARTIFACT_VERSION = "4.0.0"
npx hardhat run scripts/publish-artifact.cjs --network bscTestnet
```

The script prints the artifact ID (`keccak256(utf8("msdos4@4.0.0"))`), the
whole-file content digest (`keccak256(file)`) and confirms each chunk
separately. **123 transactions** are needed, so fund the deployer with enough
testnet BNB for the gas.

Do not truncate the console output of that script: a broken pipe makes it
terminate after a handful of chunks, and the manifest step then refuses to
publish because the chain holds fewer chunks than the manifest declares.
Redirect to a file instead.

### 3b. Publish the manifest

The manifest file lists every artifact and is the only thing a node needs to
know which network to run:

```json
{
  "artifacts": [
    {
      "name": "msdos4",
      "version": "4.0.0",
      "path": "msdos4-144.img",
      "chunkCount": 123,
      "artifactHash": "0x<keccak256 of the whole file>"
    }
  ]
}
```

```bash
$env:DOS_MANIFEST_ADDRESS = "<NetworkManifest address>"
$env:DOS_INBOX_ADDRESS = "<DosInbox address>"
$env:DOS_MANIFEST_ARTIFACTS = "manifest.json"
$env:DOS_MANIFEST_VERSION = "1"
$env:DOS_STATE_SCHEMA = "0x...0001"
$env:DOS_VM_VERSION = "1"
$env:DOS_IMAGE_COMMITMENT = "0x<keccak256 of the image>"
npx hardhat run scripts/publish-manifest.cjs --network bscTestnet
```

The manifest script refuses to publish unless the artifact actually has its
declared number of chunks **on chain** — a manifest cannot commit to an image
that was never uploaded. The `MAX_MANIFEST_BYTES` limit is 4 MiB, which covers
the 1.44 MB base image; the field is a size in bytes, so raising the limit
does not change the gas cost of the transaction.

### 3b-bis. Verify what was published

```bash
$env:DOS_MANIFEST_ADDRESS = "<NetworkManifest address>"
$env:DOS_INBOX_ADDRESS = "<DosInbox address>"
$env:DOS_IMAGE_COMMITMENT = "0x<keccak256 of the image>"
$env:DOS_ARTIFACT_HASH = "0x<keccak256 of the image>"
$env:DOS_ARTIFACT_CHUNK_COUNT = "123"
$env:DOS_LICENSE_NOTICE_LENGTH = "1080"
npx hardhat run scripts/verify-manifest.cjs --network bscTestnet
```

The script reads the manifest back from the chain events, checks the image
commitment, the artifact hash, the chunk count and the chunk index range, and
confirms that the MIT notice is stored on chain. It prints a JSON report and
exits non-zero when anything disagrees.

### 3c. License notice — required, and now enforced by the tooling

Microsoft published the MS-DOS source under the MIT license, which permits
commercial use, modification and redistribution, **provided the copyright
notice and the permission notice are included in all copies**. Publishing an
image to a public chain is distribution, so the notice must travel with it.

`NetworkManifest` therefore stores the notice on chain (`licenseNotice`,
emitted as `ManifestLicenseNotice`), and `publish-manifest.cjs` refuses to
publish without `DOS_LICENSE_NOTICE_FILE`.

```bash
$env:DOS_LICENSE_NOTICE_FILE = "docs\msdos-mit-notice.txt"
```

For anything built from the upstream v4.0 source, use the notice in
`v4.0/LICENSE` (MIT, "Copyright (c) IBM and Microsoft Corporation"). The
verified facts and the one open item are recorded in
`docs/base-image-license.md`.

**Still open:** upstream ships compiled binaries only for v1.25/v2.0; for
v4.0 it ships source only. The image this project boots is a compiled
MS-DOS **4.01** binary. Either publish a build made from the MIT-licensed
v4.0 source, or keep `Dos4.01.img` internal until its provenance is tied to
an MIT-covered artifact. Do not publish the 4.01 image claiming it is
MIT-licensed until that is settled.

Expected: a `ManifestPublished` event with version 1.
Abort if the artifacts list is empty, the digests do not match the local
files, or the chunk count on chain disagrees with the manifest.

## 4. Publish the artifacts and a signed logical transaction

```bash
$env:DOS_INBOX_ADDRESS = "<DosInbox address>"
$env:DOS_ARTIFACT_PATH = "path\to\contract.com"
$env:DOS_ARTIFACT_NAME = "contract"
$env:DOS_ARTIFACT_VERSION = "1.0.0"
npx hardhat run scripts/publish-artifact.cjs --network bscTestnet

$env:BCOS_ENVELOPE_PATH = "path\to\signed-envelope.txt"
npx hardhat run scripts/submit-carrier.cjs --network bscTestnet
```

The envelope must be signed by the **user's** wallet. The carrier key is the
relayer's own key and pays the gas.

Expected: the `DosTransaction` event with `logicalTransactionHash =
keccak256(envelope)`.
Abort if the logical hash does not match the local envelope.

## 5. Start the indexing worker and confirm the derived state

```bash
cd worker
npm ci
npx wrangler d1 migrations apply bcos-state --local
$env:BSC_RPC_URL = "https://bsc-dataseed.binance.org"
$env:BSC_RPC_FALLBACK_URLS = "https://bsc-dataseed1.defibit.io,https://bsc-dataseed1.ninicoin.io"
$env:BSC_CHAIN_ID = "97"
$env:BCOS_LOGICAL_CHAIN_ID = "32902"
$env:DOS_INBOX_ADDRESS = "<DosInbox address>"
$env:BSC_START_BLOCK = "<deploy block>"
$env:BSC_CONFIRMATIONS = "15"
npx wrangler dev --ip 127.0.0.1
```

Then query the derived state:

```bash
curl -s -X POST http://127.0.0.1:8787/ -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"bcos_getDecodedTransaction","params":{"hash":"<logical hash>"}}'
```

Expected: the decoded transaction with `chainId` `0x8086` (32902).
Abort if the worker reports a chain ID mismatch or refuses the envelope.

## 6. Run the public RPC nodes

At least two independent operators, in different regions:

```bash
docker run -d --name bcos-rpc --restart unless-stopped \
  -p 8545:8545 \
  -e BCOS_ENGINE_JWT_SECRET="$(cat /etc/bcos/engine-secret)" \
  -e BCOS_RPC_ALLOW_NON_LOOPBACK=true \
  bcos-rpc-node:latest
```

Then expose them per `operator/cloudflare-tunnel.md`, and list them in
`operator/status-page.html`.

Expected for every endpoint: `eth_chainId` → `0x8086` (32902).
Abort if any endpoint disagrees on the chain ID.

## 7. Test the bridge end to end on testnet

### 7a. Rehearse the whole flow locally first

```bash
npx hardhat run scripts/e2e-bridge.cjs --network localhost
```

The rehearsal deploys the committee bridge, deposits, anchors a finalized
source block with the threshold of signatures, mines the required depth, and
releases the funds. It also proves the refusals, and it fails if any of them
is accepted: an anchor with one signature, a release before the anchor is
final, a release with one signature, a message for a foreign token, a message
with the wrong inbound nonce, and a replay of a released message.

### 7b. Then run it against the deployed bridge

```bash
$env:BRIDGE_DESTINATION_RPC = "<destination chain RPC>"
$env:BRIDGE_DESTINATION_ADDRESS = "<BcosBridge address>"
$env:BRIDGE_VALIDATOR_PRIVATE_KEY = "<validator key>"
$env:BRIDGE_SOURCE_CHAIN_ID = "97"
$env:BRIDGE_SOURCE_BLOCK_HASH = "<finalized block hash>"
$env:BRIDGE_SOURCE_LOG_INDEX = "0"
$env:BRIDGE_RECIPIENT = "<recipient>"
$env:BRIDGE_TOKEN = "<token address on the destination chain>"
$env:BRIDGE_AMOUNT = "1000000"
npx hardhat run scripts/bridge-relayer.cjs --network bscTestnet
```

The relayer refuses to sign if the recovered address does not match the
validator deployed on the contract.

Expected: the recipient receives the tokens on the destination chain, and a
replay of the same message is rejected.

## 7c. Publish the RPC of the logical chain on Cloudflare Workers

The worker is the read-only Ethereum compatible view of the logical chain. A
wallet connects to it and sees chain 32902, while the transactions it signs are
sent to the settlement chain, where the inbox, the manifest and the bridge
live.

```bash
cd worker
npx wrangler login                       # opens the browser
npx wrangler d1 create bcos-state        # prints the database id
```

Put that id into `wrangler.toml` and set the variables for the settlement
chain:

```toml
[vars]
BSC_CHAIN_ID = "56"                      # 97 on BSC testnet
BCOS_LOGICAL_CHAIN_ID = "32902"
DOS_INBOX_ADDRESS = "<deployed DosInbox>"
BSC_START_BLOCK = "<block of the first chunk>"
BSC_CONFIRMATIONS = "15"
```

The settlement RPC endpoint is a secret, so it never lands in the repository:

```bash
npx wrangler secret put BSC_RPC_URL      # the endpoint to read the chain from
npx wrangler secret put BSC_RPC_FALLBACK_URLS
npx wrangler d1 migrations apply bcos-state
npx wrangler deploy
```

The deployment prints the public URL of the worker. That URL is the RPC of
chain 32902: add it to a wallet as a custom network with chain ID `0x8086`
(32902, hex 0x8086) and the currency set to the native asset of the settlement chain.

The worker answers `eth_chainId` with 32902, serves the derived blocks,
receipts, balances and storage of the logical chain, and forwards the calls
that describe the settlement chain.

## 8. Hand the roles to a multisig, before any value moves

Two roles decide what the network runs, and neither of them may stay with a
single key once real value is bridged:

| Role | Contract | What it allows |
|---|---|---|
| publisher | `NetworkManifest` | publish a new manifest version, which names the base image and the contracts of the network |
| owner | `BcosBridge` | rotate the validator committee and hand the bridge over |

Create a multisig first. A Safe on BSC is the usual choice: open the Safe app,
create a new safe, and add the owners. Two of three signers is the usual
setting, and the third is the recovery signer that never signs anything
routine.

Then offer the roles to the multisig:

```bash
node chain/scripts/transfer-ownership.cjs --network bscMainnet \
  --manifest <NetworkManifest address> \
  --bridge <BcosBridge address> \
  --new-owner <multisig address>
```

Both handovers take two steps. The current holder offers the role, and the
multisig accepts it:

- `NetworkManifest.acceptPublisher()`
- `BcosBridge.acceptOwnership()`

Until the multisig accepts, the old holder keeps the role, so a mistyped
address cannot lock the network out of its own manifest.

Read the result back:

```bash
node chain/scripts/verify-manifest.cjs --network bscMainnet ...
```

The published manifest names the publisher, and the bridge names the owner.

## 9. Only now: funding

Before any real value is bridged:
- Fund the **destination** side liquidity first. A bridge with deposits but
  no destination liquidity strands users.
- Set per-asset and per-block limits. The contract has no rate limiting
  yet; enforce it at the relayer and disclose it.
- Start with a small amount and watch a full confirmation window.

**Where USDT goes:** USDT is a BSC (or Base) ERC-20. The bridge's
`localToken`/`remoteToken` pair must be set to the USDT addresses on each
chain. Deploy `BcosBridge` with the correct token addresses, or the release
path will fail the `InvalidToken` check by design.

**Where it does not go:** USDT is not needed to run a node, to publish
artifacts, to publish a manifest, or to run the relayer. Those need only gas
on BSC. USDT is only needed for the liquidity side of the bridge and for the
first real user deposits.

## 9. Verification checklist before announcing anything

- [ ] All four suites green on the exact commit being deployed.
- [ ] The deployed addresses are recorded in `docs/launch-parameters.md`.
- [ ] The manifest version matches the artifacts a test node actually runs.
- [ ] A carrier transaction on testnet is indexed and derived by the Worker.
- [ ] A bridge release on testnet completes and its replay is rejected.
- [ ] Two independent public RPC endpoints answer `0x8086`.
- [ ] The trust assumptions are published: committee validators, finality
      depth, relayer key custody, and the fact that the node is not a
      validator.

## 10. Explicitly not done by this runbook

- No security audit has been performed. The threat model in
  `THREAT_MODEL.md` is preparation, not a report.
- No light client or validity proof exists; the bridge trusts a validator
  threshold.
- The Node client keeps state in memory. Durable state is a Worker/Postgres
  concern today.

# Deployment parameters

The addresses and digests below are the ones that were actually published. The
testnet deployment is a rehearsal, not a production deployment.

## BSC mainnet (chain ID 56)

| Item | Value |
|---|---|
| RPC | `https://bsc-dataseed.binance.org` with the other Binance seeds as fallbacks |
| Deployer | `0xa9f552C0Ba2a0E766E7A979E0039e84F7f1c85cd` |
| `DosInbox` | `0x7678891dabd35E3ce41814702DA2AcFF49accF8C` |
| `NetworkManifest` | `0xaFF68c3D55d0e1E3306107EFa291753Ba00841B5` |
| Multisig (Safe) | `0x5A44f92e65f7a3bC9F14261d755249D29E9A544D`, "BCOS Governor", 2 of 3 |
| Manifest publisher | the multisig, since block `0x47cd8a23` |
| `BcosBridge` | `0xe1cd45eCC8FE2495BaDB3A0385C90E6af44fCfdB` |

The bridge of the mainnet was redeployed on 2026-12-22 for chain ID 32902:
the earlier contract `0x25DC24EF88D961aE9347D1A6D4bbca2F9a49a8CE` names
`remoteChainId = 8086` and cannot move value to or from the renamed chain.
The new bridge keeps the same owner, committee, threshold, tokens and
finality depth:

The bridge on the mainnet is owned by the multisig, moves the native asset on
both sides and keeps the committee at two of three with fifteen blocks of
finality:

| | |
|---|---|
| owner | `0x5A44f92e65f7a3bC9F14261d755249D29E9A544D` (the multisig) |
| threshold | 2 of 3 validators |
| local token | the native asset, `0x0000000000000000000000000000000000000000` |
| remote token | the native asset of the logical chain, `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE` |
| finality confirmations | 15 |
| chain pair | 56 (BSC) to 32902 (BCOS) |

The multisig signers are the owner account in the browser
(`0xab3F991ee690ea79A3CD6C9b8bF19e51C494c559`), the deployer key
(`0xa9f552C0Ba2a0E766E7A979E0039e84F7f1c85cd`) and one committee key
(`0x30CAbD6566e12c1a4d00b65661aEd3a570302A65`). Any two of them can act, and
no single key can.

### The deployer key of 2026-12-22 is burned

The earlier deployer key `0x679cbB58c3F041CA323162e843aaB56077446F67` was
written into a script in the repository and pushed to the public branch, so
it was public from 12:11 and its balance was swept six minutes later. The key
is burned: it is replaced by the one above, and it must never sign anything
again. The three committee keys were not in the repository and were not
exposed, so the committee of the bridge is unchanged and still two of three.

The multisig still lists the burned key as an owner. It has to be replaced by
the new deployer, and that needs two signatures: the browser account and one
committee key. Until that happens the multisig has one owner that an
attacker controls, which is not enough to act on its own.

### The multisig of 2026-12-22

The burned key was removed from the multisig in the block `140831327` ✓. The
transaction was `swapOwner` with the browser account as the previous owner,
the burned key as the old owner and the new deployer as the new one; the
multisig is a Safe of the version `1.5.0+L2` ✓. The multisig holds
`0,0002 BNB` ✓, because a Safe without a balance cannot pay for the call it
makes and the application refuses to build a transaction for it ✓.

The owners are now the browser account, the new deployer and one committee
key ✓, and the threshold is still two of three ✓.

The manifest that was published on the mainnet is the older contract with a
single step publisher handover, so the role moved to the multisig at once. A
manifest published later keeps the two step handover, where the new publisher
has to accept.

The earlier bridge `0x91217bB800429A5cC5B88eaD8Cdc5Dc1F25F5cE5` belongs to the
first deployment. It has no owner and only moves tokens, it never received
funds, and it is left in place as it is.

| Manifest | Value |
|---|---|
| Version | 1 |
| Published at block | 140 699 132 |
| DOS image commitment | `0x6ac902b6a7eb19268aaa7cb4880767d016e171a655edbdfb4657fc19d2f7299d` |
| Artifact ID | `0xabb96cf9275950eb060a1580606e22417c97b237a25cc8efd42b8df52ecd2818` |
| Artifact size | 1,474,560 bytes in 123 chunks, no gaps |
| State schema | `0x0000000000000000000000000000000000000000000000000000000000000001` |
| VM version | 1 |
| Licence notice | MIT, 1080 bytes, stored on chain |

The base image is `msdos4-144.img`: MS-DOS 4.00 built from the MIT licensed
sources by the owner and laid out on a 1.44 M floppy. It boots to the prompt
in the project emulator and prints `Microsoft(R) MS-DOS(R) Version 4.00`.

The gas for the whole publication was about 0.0015 BNB at the 0.05 gwei floor
of the chain, and roughly 0.03 BNB at 1 gwei.

The bridge on the mainnet moves the native asset on both sides, because the
logical chain mirrors the native asset of the settlement chain. The first
deployment of the bridge is the one that still holds a mock token; the second
one is the one that carries value.

## The pool of the logical chain

The exchange of chain 32902 lives in the node: the balances, the allowances,
the reserves and the shares are kept in the state of the chain, and the
contracts `contracts/dex/USDT.COM` and `contracts/dex/POOL.COM` are the
doors to that accounting through the system call `INT 60h AH=0Dh`.

| Item | Value |
|---|---|
| Owner of the pool | `0xa9f552C0Ba2a0E766E7A979E0039e84F7f1c85cd` |
| `USDT.COM` | `0x2d18185df25D7C429127e8Fa45169298aAD09DD2` |
| `POOL.COM` | `0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295` |
| `MULTICALL.COM` | `0x6ec161aC42cb219dA0870E949CaE9a2302CbDE50` |
| `ROUTER.COM` | `0x9CbeAc5c9ABABE037CCaa0e6Be8E532A88297384` |
| Reserves after the swap and the reverse swap | 0.059996412809078469 BNB and 16.676004168751042188 USDT |
| Balance of the owner | 3.323995831248957812 USDT |

The pool is published on the settlement chain: the programs as artifacts of
the inbox and twelve signed envelopes of its history as transactions of the
inbox (the two deployments, the mint, the initialize, the addLiquidity, the
swap, the MULTICALL deployment, a native transfer, the ROUTER deployment, a
native transfer used to test the queue, a transfer signed from the fee methods
and a reverse swap through the router), all signed for chain 32902. The
mirror of the chain replays those envelopes, so the public endpoint shows the
same pool as the local node.

The pool program is `POOL@1.1.0` (327 bytes); `POOL@1.0.0` (201 bytes) is
still published under its old artifact ID and must not be republished.
`MULTICALL.COM` is `MULTICALL@1.0.0` (318 bytes). `ROUTER.COM` is
`ROUTER@1.0.0` (77 bytes) and answers `swapExactUsdtForBnb(uint256)`, the
reverse direction of the swap of the pair.

| Artifact | BSC block | Size |
|---|---|---|
| `USDT.COM` | 140 818 154 | 318 |
| `POOL.COM@1.1.0` | 140 863 858 | 327 |
| `MULTICALL.COM` | 140 853 893 | 318 |
| `ROUTER.COM` | 140 880 846 | 77 |

The replay needs the genesis of the logical chain, because the owner of the
pool holds the native asset there. The genesis lives in the table
`replay_genesis_accounts` of the database of the worker:

```sql
INSERT OR REPLACE INTO replay_genesis_accounts (address, balance, nonce, code)
VALUES ('0xa9f552c0ba2a0e766e7a979e0039e84f7f1c85cd', '100000000000000000000000', '0', '0x')
```

The nonce of the genesis is zero: the replay counts the transactions itself.
A genesis that starts at the nonce of the last published envelope makes
every transaction of the history fail with a nonce mismatch.

## The endpoint of BSC

The endpoint of the settlement chain is a secret of the worker, because a
keyed endpoint carries its key in the path and no key belongs in a
repository. The first endpoint is the gateway of PublicNode, the second one
is a keyed endpoint as well, and the public ones follow:

```powershell
"https://bsc-rpc.publicnode.com" | npx wrangler secret put BSC_RPC_URL
"https://<host>/v1/<key>" | npx wrangler secret put BCOS_RPC_URL_FALLBACK
```

The indexer reads the logs and the hash of a range in one JSON-RPC batch, so
a step of the scan costs one request of the edge. When an endpoint refuses
the request, the run stops at the block that was read last, keeps the place
in the checkpoint and answers with `200`; the next run continues from there.

## The public endpoint of chain 32902

| Item | Value |
|---|---|
| RPC | `https://8086.sementsulms.workers.dev` |
| WebSocket | `wss://8086.sementsulms.workers.dev/ws` |
| Chain ID | 32902 (`0x8086`) |
| Native asset | BNB |

The worker serves the derived state, `eth_call`, `eth_estimateGas`,
`eth_getLogs`, `eth_getBlockByNumber` and `eth_getBlockByHash`, the
standard account reads, and `eth_sendRawTransaction` for signed envelopes of
chain 32902. A wallet submits a signed envelope to the worker, the worker
stores it in `pending_transactions`, and the relayer
`chain/scripts/relay-raw-transactions.mjs` publishes it through
`DosInbox.submitTransaction` on BSC; the indexer then derives the logical
block and the receipt.

WebSocket `eth_subscribe` supports `newHeads` and `logs`; a subscription
delivers the derived head and the logs of each new logical block.

Operational facts of the public endpoint:

- **Sync.** The scheduled run takes at most `BSC_MAX_BLOCKS_PER_SYNC` (25)
  blocks per batch and `BSC_MAX_BATCHES_PER_SYNC` (12) batches, so one run
  covers 300 BSC blocks. The cron runs every minute; BSC produces a block
  about every 0.45 s (about 133 blocks a minute), so with `BSC_CONFIRMATIONS`
  of 15 the indexer keeps pace. A burst faster than 300 blocks per minute
  falls behind; the checkpoint keeps the place and the next runs catch up. A
  keyed BSC endpoint in `BSC_RPC_URL` raises the request budget.
- **Admission.** The worker derives only envelopes whose recovered sender is
  in `BCOS_LOGICAL_SIGNERS` (currently the deployer
  `0xa9f552C0Ba2a0E766E7A979E0039e84F7f1c85cd`). An envelope of another
  account is validated and queued, but never becomes a logical transaction:
  adding a bot means adding its address to that list and redeploying.
- **Opening the chain.** `BCOS_LOGICAL_SIGNERS = "*"` makes the chain public:
  any sender whose envelope reaches the inbox is derived. The operator then
  pays the BSC carrier gas of every queued envelope, so the public rule
  belongs together with a relayer that only publishes envelopes of senders
  it knows, or with a deposit that covers the carrier cost. The default
  stays closed.
- **Funding.** The native asset lives in the genesis of the replay; there is
  no faucet and no token bridge for it. `chain/scripts/fund-logical-account.mjs`
  signs a native transfer from the owner of the genesis to an account; the
  account must be in `BCOS_LOGICAL_SIGNERS` before the script sends.
- **Relayer.** `eth_sendRawTransaction` does not publish to BSC by itself.
  The queue in `pending_transactions` is drained by
  `chain/scripts/relay-raw-transactions.mjs`, which the operator runs with a
  funded key (or schedules); an empty queue means the step is up to date.
  The relayer does not sign logical transactions; it republishes the exact
  envelope the wallet signed.
- **Fees.** The logical chain's base fee is 1 gwei, so a signed envelope must
  carry `maxFeePerGas >= 1 gwei` (or a legacy `gasPrice` at or above it);
  `eth_gasPrice` of the worker answers with 2 gwei, `eth_maxPriorityFeePerGas`
  with 1 gwei and `eth_feeHistory` with a 1 gwei base fee and a 1 gwei
  reward, so a wallet that asks the worker for a price builds an envelope
  the chain accepts. A bot that hard-codes the settlement chain's 0.05 gwei
  gets its envelope rejected as "Gas price below base fee".

## BSC testnet (chain ID 97)

| Item | Value |
|---|---|
| RPC | `https://data-seed-prebsc-1-s1.bnbchain.org:8545` |
| Deployer | `0x679cbB58c3F041CA323162e843aaB56077446F67` |
| `DosInbox` | `0x8aC87dc6765362E523B94B0683592dB2c93Db7d4` |
| `NetworkManifest` | `0x58651dA4C4D469Ac99a1aDBAfE0ECE3eABc62b40` |
| `BcosBridge` | `0x03d19FBfd8beaF6881e1b01c6BD09e9C3EB5422e` |
| Bridge local token (mock) | `0x08809960E6DCb350B3066974Cf3da0F5F67a7f4c` |

## Published manifest

| Item | Value |
|---|---|
| Version | 1 |
| Published at block | 149802966 |
| DOS image commitment | `0x6ac902b6a7eb19268aaa7cb4880767d016e171a655edbdfb4657fc19d2f7299d` |
| Artifact ID | `0xabb96cf9275950eb060a1580606e22417c97b237a25cc8efd42b8df52ecd2818` |
| Artifact size | 1,474,560 bytes in 123 chunks |
| State schema | `0x0000000000000000000000000000000000000000000000000000000000000001` |
| VM version | 1 |
| Licence notice | MIT, 1080 bytes, stored on chain |

The base image is `msdos4-144.img`: MS-DOS 4.00 built from the MIT licensed
sources by the owner and laid out on a 1.44 M floppy. It boots to the prompt
in the project emulator and prints `Microsoft(R) MS-DOS(R) Version 4.00`.

## Bridge committee

| Item | Value |
|---|---|
| Validators | `0x1A5c06D565A126883b1a35ce2F807E8BC78E4456`, `0x30CAbD6566e12c1a4d00b65661aEd3a570302A65`, `0xd403ecb34B9BEdBC91C2978152efaB1B9e4D795A` |
| Threshold | 2 of 3 |
| Local chain (settlement) | 97, BSC testnet |
| Remote chain | 32902 (0x8086), BCOS |
| Finality confirmations | 15 |
| Message domain | `0x585361b24b85f35973a96e91bbc0b328b312bff8990ac491ee84ee0a8b7e2292` |

The secret keys live in a file outside the repository. Only the public
validator addresses are on chain.

## Bridge rehearsal between two chains

The bridge was exercised in both directions between the BSC testnet and a
local node that carries the BCOS chain ID 32902.

| Direction | Source | Destination | Result |
|---|---|---|---|
| BSC to BCOS | BSC testnet block 149 809 055 | local 32902, anchor at block 139 | released 1000, recipient balance 1000 |
| BCOS to BSC | local 32902 block 156 | BSC testnet, anchor at block 149 809 121 | released 1000, recipient balance 1000, bridge liquidity spent |

Both runs used two of the three validator signatures, and the release waited
for the anchor to be buried under the fifteen required blocks: on the local
chain the blocks are mined on demand, on BSC testnet they arrive on their own.
The validator keys only sign; a separate relayer key pays the gas.

## Before a production deployment

- `remoteToken` is immutable and still points at the mock token on this
  deployment. Deploy the bridge again with `BRIDGE_REMOTE_TOKEN` set to the
  token address on chain 32902.
- The token on the settlement side is a mock as well. Use a real ERC-20 with
  the liquidity model the runbook describes.
- The validator keys are test keys. A production committee needs a real key
  set, and the seed that derives it must never reach a chain or a repository.
- The committee design is a trust assumption, not a light client. It has to be
  disclosed to users, and it needs an external audit.

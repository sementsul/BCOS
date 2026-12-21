# Deployment parameters

The addresses and digests below are the ones that were actually published. The
testnet deployment is a rehearsal, not a production deployment.

## BSC mainnet (chain ID 56)

| Item | Value |
|---|---|
| RPC | `https://bsc-dataseed.binance.org` with the other Binance seeds as fallbacks |
| Deployer | `0x679cbB58c3F041CA323162e843aaB56077446F67` |
| `DosInbox` | `0x7678891dabd35E3ce41814702DA2AcFF49accF8C` |
| `NetworkManifest` | `0xaFF68c3D55d0e1E3306107EFa291753Ba00841B5` |
| `BcosBridge` | `0x91217bB800429A5cC5B88eaD8Cdc5Dc1F25F5cE5` |
| Bridge local token | `0x9e0945719524D23394D93E8b1f3C356896b2E47A` (mock token, see below) |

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

The bridge on the mainnet currently holds a mock token, because the asset of
the logical chain is the native asset and the bridge contract only moves
ERC-20 tokens. The final asset model has to be settled before the bridge is
used with value: bridging the native asset means the contract has to learn to
move it.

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
| Remote chain | 8086, BCOS |
| Finality confirmations | 15 |
| Message domain | `0x585361b24b85f35973a96e91bbc0b328b312bff8990ac491ee84ee0a8b7e2292` |

The secret keys live in a file outside the repository. Only the public
validator addresses are on chain.

## Bridge rehearsal between two chains

The bridge was exercised in both directions between the BSC testnet and a
local node that carries the BCOS chain ID 8086.

| Direction | Source | Destination | Result |
|---|---|---|---|
| BSC to BCOS | BSC testnet block 149 809 055 | local 8086, anchor at block 139 | released 1000, recipient balance 1000 |
| BCOS to BSC | local 8086 block 156 | BSC testnet, anchor at block 149 809 121 | released 1000, recipient balance 1000, bridge liquidity spent |

Both runs used two of the three validator signatures, and the release waited
for the anchor to be buried under the fifteen required blocks: on the local
chain the blocks are mined on demand, on BSC testnet they arrive on their own.
The validator keys only sign; a separate relayer key pays the gas.

## Before a production deployment

- `remoteToken` is immutable and still points at the mock token on this
  deployment. Deploy the bridge again with `BRIDGE_REMOTE_TOKEN` set to the
  token address on chain 8086.
- The token on the settlement side is a mock as well. Use a real ERC-20 with
  the liquidity model the runbook describes.
- The validator keys are test keys. A production committee needs a real key
  set, and the seed that derives it must never reach a chain or a repository.
- The committee design is a trust assumption, not a light client. It has to be
  disclosed to users, and it needs an external audit.

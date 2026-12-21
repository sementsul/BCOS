# Machine-readable specifications

| File | Purpose |
|---|---|
| `abi.json` | `DosInbox` ABI: `submitTransaction`, `publishArtifact`, `anchorSnapshot` plus the three events. |
| `envelope.schema.json` | JSON Schema for a signed BCOS logical transaction envelope. |
| `eip155-8086.json` | Chain-list entry for `ethereum-lists/chains` (Chainlist.org), viem and other wallets. |

## Before submitting the chain-list pull request

`eip155-8086.json` is a **template**. It is not ready to be merged upstream:

1. Replace the `rpc` array with the real public HTTPS RPC URLs. The current
   `http://127.0.0.1:8545` entry is the local development node and must not
   ship in a wallet catalogue.
2. Set `infoURL` to the published documentation URL, not a placeholder path.
3. Add `iconUrls` and `explorers` once a block explorer exists.
4. `nativeCurrency` is BNB because the settlement asset on BSC is BNB and the
   logical chain mirrors it; confirm this before publishing.
5. The `faucets` array is empty on purpose. Do not advertise a faucet that
   does not exist.

Wallets will only show the chain after the pull request is merged, so this
step depends on running a public RPC node.

## Wallet behaviour to verify before advertising

MetaMask supports a custom chain, but the node must answer:

- `eth_chainId` → `0x1f96` (8086)
- `net_version` → `8086`
- `eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`, `eth_getStorageAt`
- `eth_sendRawTransaction` with a chain-protected Legacy or EIP-1559 envelope
- `eth_getTransactionByHash` and `eth_getTransactionReceipt`
- `eth_blockNumber` and `eth_getBlockByNumber`

`eth_getStorageAt` accepts both the canonical quantity form (`0x1`) and the
padded 32-byte storage word (`0x000…01`) that ethers, viem and MetaMask send.

Note that BCOS executes DOS `.COM` programs, not EVM bytecode: `eth_call` here
follows the BCOS `.COM` call convention documented in `COM_ABI.md`, so an
unmodified Uniswap router or Solidity dapp will not work on this chain.

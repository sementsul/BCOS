# Machine-readable specifications

| File | Purpose |
|---|---|
| `abi.json` | `DosInbox` ABI: `submitTransaction`, `publishArtifact`, `anchorSnapshot` plus the three events. |
| `envelope.schema.json` | JSON Schema for a signed BCOS logical transaction envelope. |
| `eip155-32902.json` | Chain-list entry for `ethereum-lists/chains` (Chainlist.org), viem and other wallets. |

## Before submitting the chain-list pull request

`eip155-32902.json` now carries the public endpoint and its WebSocket:

1. `rpc` is `https://8086.sementsulms.workers.dev` and
   `wss://8086.sementsulms.workers.dev/ws`.
2. `infoURL` and `explorers` point at the published site. The explorer entry
   uses `standard: "none"`, because the site is a documentation page and not
   an Etherscan-style block explorer.
3. `nativeCurrency` is BNB because the settlement asset on BSC is BNB and the
   logical chain mirrors it.
4. `faucets` is empty on purpose. Do not advertise a faucet that does not
   exist.
5. The logical chain is not an EVM bytecode chain: the RPC surface is
   Ethereum-shaped, while the contracts are DOS `.COM` programs.

Submitting the pull request still needs a GitHub session of the owner of the
repository; the template is ready to copy to
`_data/chains/eip155-32902.json` of `ethereum-lists/chains`. The same object
is the `viem/chains` definition of `bcos`.

## Wallet behaviour to verify before advertising

MetaMask supports a custom chain, but the node must answer:

- `eth_chainId` → `0x8086` (32902)
- `net_version` → `32902`
- `eth_getBalance`, `eth_getTransactionCount`, `eth_getCode`, `eth_getStorageAt`
- `eth_sendRawTransaction` with a chain-protected Legacy or EIP-1559 envelope
  for chain 32902 (queued for the relayer)
- `eth_getTransactionByHash` and `eth_getTransactionReceipt`
- `eth_blockNumber` and `eth_getBlockByNumber`
- `eth_getBlockByHash`, `eth_syncing`, `eth_gasPrice`, `eth_estimateGas`
- `eth_subscribe` (`newHeads`, `logs`) over `wss://8086.sementsulms.workers.dev/ws`

`eth_getStorageAt` accepts both the canonical quantity form (`0x1`) and the
padded 32-byte storage word (`0x000…01`) that ethers, viem and MetaMask send.

Note that BCOS executes DOS `.COM` programs, not EVM bytecode: `eth_call` here
follows the BCOS `.COM` call convention documented in `COM_ABI.md`, so an
unmodified Uniswap router or Solidity dapp will not work on this chain.

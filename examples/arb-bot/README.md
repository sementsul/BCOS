# Arbitrage bot example (Chain ID 8086)

This example shows the intended integration path for a trading bot against the
BCOS RPC surface. It is a **reference skeleton**, not a profit-claiming bot:
no economics are validated yet, and the fee/price assumptions below are
placeholders that must be measured before any live use.

## What a bot needs

1. **Read pool state.** `eth_getStorageAt` returns the Uniswap-V2-style reserve
   and total-supply slots of the `.COM` pool contract, so a bot can compute the
   local price with the same constant-product math the contract uses.
2. **Compare against an external venue.** The bot quotes the same trade on the
   external venue and computes the output difference.
3. **Send a signed BCOS transaction.** `eth_sendRawTransaction` accepts a
   chain-protected Legacy or EIP-1559 envelope for logical chain ID `8086`.
   The bot signs locally; the RPC node never receives a private key.
4. **Read the receipt.** `eth_getTransactionReceipt` returns the DOS `.COM`
   execution receipt with `status`, `gasUsed` and logs.

## Deterministic ordering

The canonical order of BCOS transactions is derived from finalized BSC
`DosInbox` events, so there is no private mempool inside BCOS. A bot cannot
front-run by hiding a transaction in BCOS itself, because the carrier envelope
is anchored on BSC and replayed deterministically by every node.

## Caveats

- BCOS executes DOS `.COM` programs, not EVM bytecode. A bot written for
  Uniswap must call the `.COM` pool through the documented ABI
  (`COM_ABI.md`), not through `eth_call` with Solidity ABI encoding.
- This is not EVM-compatible: `eth_call` here follows the BCOS `.COM` call
  convention, so an unmodified Uniswap router will not work.
- Relayer economics (for example sharing a fraction of the collected fee with
  the carrier that published the envelope to BSC) are a protocol decision that
  has not been made yet. Do not build a business model on an assumed split.

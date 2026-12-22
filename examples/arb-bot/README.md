# Arbitrage bot example (Chain ID 32902)

This example shows the integration path for a trading bot against the BCOS RPC
surface. It is a **reference bot**, not a profit-claiming one: the quote
excludes gas, the BSC carrier cost and the relayer cost, and the pool holds
only 0.06 BNB of liquidity, so a live trade is a test of the plumbing rather
than a business.

## What a bot needs

1. **Read pool state.** `getReserves()` (selector `0x0902f1ac`) returns the
   two reserves of the `.COM` pair; `balanceOf(address)`, `totalSupply()`,
   `token0()`, `token1()` and `slot0()` answer the standard calls. The run
   falls back to `eth_getStorageAt` of the two reserve slots if the call is
   not answered.
2. **Compare against an external venue.** The bot quotes the same trade on the
   external venue and computes the output difference.
3. **Pick the direction.** The pair has two directions, each its own contract:
   - `POOL.COM` at `0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295`:
     `swapExactBnbForUsdt(uint256)` — `0xad5cc23d`.
   - `ROUTER.COM` at `0x9CbeAc5c9ABABE037CCaa0e6Be8E532A88297384`:
     `swapExactUsdtForBnb(uint256)` — `0x56cb55da`.
4. **Send a signed BCOS transaction.** `eth_sendRawTransaction` accepts a
   chain-protected Legacy or EIP-1559 envelope for logical chain ID `32902`.
   The bot signs locally; the RPC node never receives a private key. The
   worker queues the envelope and the relayer
   `chain/scripts/relay-raw-transactions.mjs` publishes it through
   `DosInbox.submitTransaction` on BSC.
5. **Read the receipt.** `eth_getTransactionReceipt` returns the DOS `.COM`
   execution receipt with `status`, `gasUsed` and logs; `Swap` and `Sync`
   use the canonical Uniswap-V2 topics.

## Run it

```powershell
# Both directions at the live pair and the live BNB price of 440.7 USDT.
node examples/arb-bot/arb-bot.mjs `
  --rpc https://8086.sementsulms.workers.dev `
  --markets `
  --amount 10000000000000000 `
  --external-bnb-price 440700000000000000000

# One direction against an external quote.
node examples/arb-bot/arb-bot.mjs `
  --rpc https://8086.sementsulms.workers.dev `
  --pool 0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295 `
  --token-a 0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295 `
  --token-b 0xdE2B72a7F1E893A00a5CbeF876E0FCEB01dfd295 `
  --amount 10000000000000000 `
  --external-out 4407000000000000000
```

The `--markets` mode prints the calldata of both swaps under `trades`, so a
wallet or a signing step takes the target and the bytes from the report.

The pair was created with a price far from the market (0.06 BNB for 16.675
USDT, about 278 USDT per BNB at the time of writing). At the market price of
440.7 USDT per BNB, the `usdtForBnb` direction quotes a wider output than the
external sale: that is the economically interesting side today. The bot
reports it as a candidate, not as a profit — the 0.31% plus BSC carrier cost
must be priced first, and the liquidity is small enough that price impact
dominates.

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
- **The sender must be an account of the chain.** The worker follows signed
  envelopes whose recovered sender is in `BCOS_LOGICAL_SIGNERS` of its
  configuration (the deployer `0xa9f552C0Ba2a0E766E7A979E0039e84F7f1c85cd`).
  A third-party bot has to get its account added to that list, or the
  envelope is queued but never derived into a logical block. That is the
  open admission decision of the deployment.
- Relayer economics (for example sharing a fraction of the collected fee with
  the carrier that published the envelope to BSC) are a protocol decision that
  has not been made yet. Do not build a business model on an assumed split.

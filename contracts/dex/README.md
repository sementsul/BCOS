# BCOS DEX COM contracts

This directory contains 16-bit FASM sources for the `USDT.COM` and `POOL.COM`
contracts of the logical chain.

Both contracts are thin doors to the accounting of the exchange, which the
node owns. A contract keeps no balances itself: it asks the runtime through
the system call `INT 60h AH=0Dh` and reports the answer. The request is the
calldata of the call with its first byte replaced by the operation, so a
contract never has to copy the arguments. The answer is a flag and two
words: the flag says whether the exchange accepted the operation, the words
carry the result.

When the exchange refuses an operation, the call fails as a whole: the
transaction ends with a failed status and the block keeps nothing of it.

## The contracts

`USDT.COM` — the token of the chain:

| call | meaning |
| --- | --- |
| `mint(address,uint256)` | mints the token to an account |
| `balanceOf(address)` | the balance of an account |
| `totalSupply()` | the supply of the token |
| `decimals()` | the number of the decimals, eighteen |
| `transfer(address,uint256)` | moves the token to an account |
| `approve(address,uint256)` | lets another account spend the token |
| `allowance(address,address)` | what another account may spend |

`POOL.COM` — the pair of the native asset and the token:

| call | meaning |
| --- | --- |
| `initialize(address,address)` | names the two assets of the pair |
| `addLiquidity(uint256,uint256)` | adds the native asset and the token |
| `swapExactBnbForUsdt(uint256)` | swaps the native asset for the token |
| `getReserves()` | the reserves of the pair |
| `removeLiquidity(uint256)` | takes the share of a provider back |

`ROUTER.COM` — the reverse direction of the swap:

| call | meaning |
| --- | --- |
| `swapExactUsdtForBnb(uint256)` | sells the token into the pair for the native asset |

The account that owns the funds is the caller of the contract: the exchange
takes the native asset and the token from that account, so a call to the pool
carries no value of its own.

## The accounting

The node keeps the balances, the allowances, the reserves and the shares of
the providers. The pairs are Uniswap-V2 shaped: the swap takes 0.3% of the
input, the first provider locks the minimum liquidity of the pair, and the
events `Mint`, `Swap`, `Sync` and `Burn` carry the change. The events use the
canonical signatures of a Uniswap-V2 pair —
`Swap(address,uint256,uint256,uint256,uint256,address)`,
`Sync(uint112,uint112)`, `Mint(address,uint256,uint256)` and
`Burn(address,uint256,uint256,address)` — so an indexer of a Solidity pair
reads the logs of the DOS pool without a special case. A mint of the token
also emits `Transfer(address,address,uint256)`.

## Build and run

Build from Windows PowerShell:

```powershell
$env:FASM = "C:\path\to\FASM.EXE"
.\contracts\dex\build.ps1
```

The result is `USDT.COM` and `POOL.COM`, suitable for deployment through the
BCOS local `.COM` chain. The node needs the addresses of the two contracts
before it starts, because the accounting of the exchange is bound to them:

```powershell
$env:BCOS_DEX_USDT_ADDRESS = "0x..."
$env:BCOS_DEX_POOL_ADDRESS = "0x..."
node node\dist\cli.js
```

`chain/scripts/dex-pool.mjs` deploys both contracts, fills the pair with
0.05 BNB and 20 USDT, swaps 0.01 BNB for the token and prints the reserves:

```powershell
$env:DEX_RPC = "http://127.0.0.1:8550"
node chain\scripts\dex-pool.mjs
```

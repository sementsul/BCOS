# BCOS DEX COM contracts

This directory contains 16-bit FASM sources for the prototype `USDT.COM` and generic `POOL.COM` contracts.

The current `USDT.COM` and `POOL.COM` binaries are intentionally unsupported stubs. They set carry and halt; they do not claim to return balances, reserves, or perform swaps. The stateful DEX runtime is the only implemented accounting path.

- `USDT.COM` dispatches ERC-20-style view selectors and exposes `decimals`, `totalSupply`, and `balanceOf`.
- `POOL.COM` stores `token0` and `token1` under 32-byte storage slots. It has no hard-coded BNB or USDT addresses.
- `initialize(address,address)` stores the two ABI addresses through `INT 60h AH=04h`.
- `getReserves()` reads pool reserve storage through `INT 60h AH=03h`.
- `swap(...)` is reserved for the full cross-contract transfer implementation; it currently rejects execution rather than pretending to swap.

Build from Windows PowerShell:

```powershell
$env:FASM = "C:\path\to\FASM.EXE"
.\contracts\dex\build.ps1
```

The result is `USDT.COM` and `POOL.COM`, suitable for deployment through the BCOS local `.COM` chain or artifact publication once the state pipeline is complete.

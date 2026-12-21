# BCOS `.COM` ABI

BCOS executes DOS `.COM` programs only. No EVM bytecode is accepted as a
contract.

## Process and memory layout

- The program is loaded at `PSP:0100`; bytes `0x00..0xFF` are the 256-byte
  Program Segment Prefix (PSP).
- DOS stores the command tail in `PSP:0080..0080+length` and the final `CR`
  at `PSP:0081+length`.
- The standard stack pointer is set to `0xFFFE`; `SP:0xFFFE` and `SP:0xFFFF`
  contain a word terminator.
- Nested execution uses deterministic instruction and gas accounting; a
  host-controlled step limit is required.

## Process context

`INT 60h` with `AH=05h` writes a 108-byte execution record at `ES:DI`:

| Offset | Size | Field |
|---:|---:|---|
| 0 | 20 | sender |
| 20 | 20 | origin |
| 40 | 32 | value |
| 72 | 8 | block number |
| 80 | 8 | timestamp |
| 88 | 20 | contract address |

For a domain-separated chain ID, `INT 60h AH=0Ch` writes the 32-byte
big-endian Chain ID `0x8086` at `ES:DI`; it is additive and does not extend
the legacy `AH=05h` record.

## Returned data

BCOS uses DOS `.COM` semantics, not EVM return ABI. `INT 60h AH=02h` returns
the current `returnData` for the active execution.

## Portable syscalls

| AH | Description |
|---:|---|
| `01h` | copy calldata `DS:DX` → memory, `CX` length, returns length in `AX` |
| `02h` | set/return data with ES:DI/CX; `DX:SI` return data |
| `03h` | read storage `DS:SI` key → `ES:DI` value |
| `04h` | write storage key `DS:SI` from value `DS:DX` |
| `05h` | execution context, 108 bytes |
| `06h` | native value transfer `DS:SI` recipient pointer, `DS:DX` 32-byte amount |
| `07h` | Keccak-256 `DS:SI` input, `CX` length, output `ES:DI` |
| `08h` | EVM-style `ecrecover` input → 32-byte output |
| `09h` | cross-contract call with `DS:SI` target, `DS:DX` value, `DS:BX` calldata, `CX` input length, `BP` max return length |
| `0Ah` | log event `DS:SI` topics and `DS:DX` data |
| `0Bh` | U256 operation `DS:SI` operands → `ES:DI` |
| `0Ch` | write chain ID |

Cross-contract calls are guarded so a target already present in the current
execution chain cannot re-enter (`CF` set).

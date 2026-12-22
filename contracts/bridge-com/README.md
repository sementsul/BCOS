# BCOS `.COM` contracts

Contracts of the logical chain are DOS `.COM` programs. They call the
network through `INT 60h`, and every contract includes `bcos.inc`, which
holds the fixed addresses of the system area and the macros for the calls.

## The deposit contract

`DEPOSIT.asm` locks a deposit on chain 32902. The value that comes with the
call stays in the contract, and the contract announces the deposit with an
event, so that a relayer can find it without reading the whole state.

| | |
|---|---|
| selector | `0xf340fa01`, the first four bytes of `keccak256("deposit(address)")` |
| calldata | the selector followed by the recipient, 24 bytes in all |
| topic | `keccak256("Deposit(address,uint256)")` |
| event data | the recipient, 20 bytes, followed by the value, 32 bytes, big endian |
| value | the value of the call, which stays in the contract |

The event is checked in `node/test/deposit-com.test.mjs`, which runs the
assembled program in the engine of the node and reads the log back.

## The interface

`bcos.inc` gives a contract:

| Macro | What it does |
|---|---|
| `BCOS_READ_CTX` | reads the execution context into the system area |
| `BCOS_READ_CALLDATA buffer, limit` | copies the calldata into a buffer, the length ends in AX |
| `BCOS_CHECK_LENGTH actual, expected` | fails unless the length is the expected one |
| `BCOS_CHECK_VALUE` | fails when the call carries no value |
| `BCOS_HASH input, length, output` | writes the Keccak-256 hash of a string |
| `BCOS_EMIT_LOG topics, data, length` | emits an event |
| `BCOS_REVERT` | leaves the program |

The context sits at `0290h` in memory and holds the sender, the origin, the
value, the block number, the timestamp and the address of the contract.

## Three traps of a COM file

**The file offset and the address are not the same number.** A COM file is
loaded at the program segment prefix, so the assembler numbers the file from
zero while the processor numbers the memory from the prefix. The `org 100h`
at the top of a contract lines the two up for the code. The addresses of the
system area are written the way the processor sees them, and the buffers of
a contract follow the code, where both count the same way.

**A plain 8086 has no near conditional jump.** The two byte opcode `0F` is
`POP CS` on that processor, so the assembler reaches for a near jump when a
target is out of reach of a short one, and the program then runs something
the processor cannot run. Every conditional jump of a contract has to be a
short jump, which is why every check of a contract leaves the program right
where it stands instead of jumping to an exit somewhere else.

**There is no double word form on a plain 8086.** A `mov` of four bytes
carries the operand size prefix `66h`, which the processor does not know.
The topic of the event is written as sixteen words instead, each of them the
way the processor stores it.

## The buffers

The working buffers are declared with `rb` after the code of the contract.
The assembler lays them out, so they cannot overlap each other, the context
or the code.

## Writing a contract

Copy `TEMPLATE.asm`, name the copy after the contract, and fill in the
handler of the function selector. The checks that every contract needs are
already there: the length of the calldata, the value that comes with the
call, the four byte selector and a safe exit.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File build.ps1
```

The build script checks the exit code of the assembler, because a failed
assembly writes no output and would otherwise look like a program that does
not run.

## The next step

Contracts written in C under Open Watcom or `ia16-elf-gcc` in the flat 16
bit model, with a thin wrapper over `INT 60h`, would give the same `.COM`
output with types and a stack. The wrapper only needs the macros of
`bcos.inc` expressed as functions.

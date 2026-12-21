# BCOS `.COM` contracts

Contracts of the logical chain are DOS `.COM` programs. They call the
network through `INT 60h`, and every contract includes `bcos.inc`, which
holds the fixed addresses of the system area and the macros for the calls.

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

## Two traps of a COM file

**The file offset and the address are not the same number.** A COM file is
loaded at the program segment prefix, so the assembler numbers the file from
zero while the processor numbers the memory from the prefix. The `org 100h`
at the top of a contract lines the two up for the code, and the addresses of
the system area are therefore written a hundred lower in the source than they
are in memory: a context that lives at `0290h` is `0190h` in the source.
`bcos.inc` holds that shift in one place.

**A plain 8086 has no near conditional jump.** The two byte opcode `0F` is
`POP CS` on that processor, so the assembler reaches for a near jump when a
target is out of reach of a short one, and the program then runs something
the processor cannot run. Every conditional jump of a contract has to be a
short jump, which is why the failure exit sits at the top of the program and
why a contract that grows too large has to be restructured.

## The buffers

The working buffers are declared with `rb` at the end of the contract, after
an `org` that places them at `0400h` in memory, well past the context that
ends at `02FCh`. The assembler lays them out, so they cannot overlap each
other, the context or the code.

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

# Counter COM example

`COUNTER.asm` is a small DOS `.COM` example using the BCOS syscall ABI.
It demonstrates the required base routines:

1. `INT 60h AH=04h` writes a 32-byte storage value to a specified slot;
2. `INT 60h AH=03h` reads that value into the output buffer;
3. the process halts deterministically.

This is not a production counter contract; it shows the assembler to `.COM`
to deterministic simulation sequence.

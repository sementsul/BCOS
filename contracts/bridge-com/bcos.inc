; BCOS contract interface.
;
; Every DOS contract of the network includes this file. It holds the fixed
; addresses of the system area and the macros that wrap the INT 60h calls,
; so that a contract never has to remember a register number or an offset.
;
; The system area is fixed and must not be touched:
;
;   0290h  execution context, 108 bytes, ending at 02FCh
;
; A COM file is loaded at the program segment prefix, so the assembler and
; the processor count differently: the assembler numbers the file from zero,
; the processor numbers the memory from the program segment prefix. The org
; of 100h at the top of the contract lines the two up for the code, and the
; addresses of the system area are therefore written the way the assembler
; sees them, which is a hundred lower than the address in memory. A context
; that lives at 0290h in memory is 0190h in the source.
;
; The context holds:
;
;   +00h  sender, 20 bytes
;   +14h  origin, 20 bytes
;   +28h  value, 32 bytes, big endian
;   +48h  block number, 8 bytes, big endian
;   +50h  timestamp, 8 bytes, big endian
;   +58h  contract address, 20 bytes
;
; The working buffers of a contract are declared with rb or rw at the end of
; the contract, after an org that places them at 0400h or above. The
; assembler then lays them out without overlap, and no buffer can reach the
; context or the code.
;
; Every contract defines the label bcos_fail, where the macros send a
; contract that cannot continue. The label has to stay within a short jump
; of every check, because a plain 8086 has no near conditional jump: the two
; byte opcode 0F is POP CS on that processor.

CONTEXT_BASE   equ 0190h
CONTEXT_SIZE  equ 108
CONTEXT_END   equ CONTEXT_BASE + CONTEXT_SIZE - 1

CTX_SENDER    equ CONTEXT_BASE + 0
CTX_ORIGIN    equ CONTEXT_BASE + 20
CTX_VALUE     equ CONTEXT_BASE + 40
CTX_BLOCK     equ CONTEXT_BASE + 72
CTX_TIME      equ CONTEXT_BASE + 80
CTX_ADDRESS   equ CONTEXT_BASE + 88

; The last eight bytes of the value are its lowest bytes, because the value
; is stored big endian. A value that is a multiple of two to the sixty fourth
; has them all zero, so the contract checks them and the relayer checks the
; value itself from the receipt.
CTX_VALUE_LOW equ CTX_VALUE + 24

; Reads the execution context into the system area.
macro BCOS_READ_CTX {
    mov ax,0500h
    mov di,CONTEXT_BASE
    int 60h
    jc bcos_fail
}

; Copies the calldata into a buffer. The length ends up in AX.
macro BCOS_READ_CALLDATA buffer, limit {
    mov ax,0100h
    mov dx,buffer
    mov cx,limit
    int 60h
    jc bcos_fail
}

; Fails the contract unless the length in AX is the expected one.
macro BCOS_CHECK_LENGTH actual, expected {
    cmp actual,expected
    jne bcos_fail
}

; Fails the contract unless the value is not zero.
macro BCOS_CHECK_VALUE {
    mov ax,[ds:CTX_VALUE_LOW]
    or ax,[ds:CTX_VALUE_LOW+2]
    jz bcos_fail
    mov ax,[ds:CTX_VALUE_LOW+4]
    or ax,[ds:CTX_VALUE_LOW+6]
    jz bcos_fail
}

; Writes the Keccak-256 hash of a string into a buffer.
macro BCOS_HASH input, length, output {
    mov ax,0700h
    mov si,input
    mov di,output
    mov cx,length
    int 60h
    jc bcos_fail
}

; Emits an event. The topics buffer starts with the number of topics.
macro BCOS_EMIT_LOG topics, data, length {
    mov ax,0A00h
    mov si,topics
    mov dx,data
    mov cx,length
    int 60h
}

; Leaves the program.
macro BCOS_REVERT {
    hlt
}

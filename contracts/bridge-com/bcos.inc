; BCOS contract interface.
;
; Every DOS contract of the network includes this file. It holds the fixed
; addresses of the system area and the macros for the calls, so that a
; contract never has to remember a register number or an offset.
;
; The system area is fixed and must not be touched:
;
;   0290h  execution context, 108 bytes, ending at 02FCh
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
; The addresses of the system area are written the way the processor sees
; them. A contract that names a buffer of its own places it after the last
; instruction of the code, where the assembler and the processor count the
; same way, and uses the name of the buffer as it stands.
;
; Every check leaves the program right where it stands, so that a contract
; never needs a jump over a distance. A plain 8086 has no near conditional
; jump: the two byte opcode 0F is POP CS on that processor, and the
; assembler would otherwise reach for a jump the machine does not have.

CONTEXT_BASE   equ 0290h
CONTEXT_SIZE  equ 108
CONTEXT_END   equ CONTEXT_BASE + CONTEXT_SIZE - 1

CTX_SENDER    equ CONTEXT_BASE + 0
CTX_ORIGIN    equ CONTEXT_BASE + 20
CTX_VALUE     equ CONTEXT_BASE + 40
CTX_BLOCK     equ CONTEXT_BASE + 72
CTX_TIME      equ CONTEXT_BASE + 80
CTX_ADDRESS   equ CONTEXT_BASE + 88

; The last eight bytes of the value are its lowest bytes, because the value
; is stored big endian. The relayer checks the value itself from the
; receipt, so this check only rejects a call that carries nothing.
CTX_VALUE_LOW equ CTX_VALUE + 24

; Reads the execution context into the system area.
macro BCOS_READ_CTX {
    mov ax,0500h
    mov di,CONTEXT_BASE
    int 60h
    jnc @ctx_ok
    BCOS_REVERT
    @ctx_ok:
}

; Copies the calldata into a buffer. The length ends up in AX.
macro BCOS_READ_CALLDATA buffer, limit {
    mov ax,0100h
    mov dx,buffer
    mov cx,limit
    int 60h
    jnc @data_ok
    BCOS_REVERT
    @data_ok:
}

; Fails the contract unless the length in AX is the expected one.
macro BCOS_CHECK_LENGTH actual, expected {
    cmp actual,expected
    je @len_ok
    BCOS_REVERT
    @len_ok:
}

; Fails the contract unless the value is not zero.
macro BCOS_CHECK_VALUE {
    mov ax,[ds:CTX_VALUE_LOW]
    or ax,[ds:CTX_VALUE_LOW+2]
    jnz @value_ok
    BCOS_REVERT
    @value_ok:
    mov ax,[ds:CTX_VALUE_LOW+4]
    or ax,[ds:CTX_VALUE_LOW+6]
    jnz @value_ok2
    BCOS_REVERT
    @value_ok2:
}

; Writes the Keccak-256 hash of a string into a buffer.
macro BCOS_HASH input, length, output {
    mov ax,0700h
    mov si,input
    mov di,output
    mov cx,length
    int 60h
    jnc @hash_ok
    BCOS_REVERT
    @hash_ok:
}

; Emits an event. The topics buffer starts with the number of topics.
macro BCOS_EMIT_LOG topics, data, length {
    mov ax,0A00h
    mov si,topics
    mov dx,data
    mov cx,length
    int 60h
}

; Reaches the accounting of the decentralised exchange. The request is the
; calldata of the call with its first byte replaced by the operation, so the
; contract never has to copy the arguments: the operation sits at the start
; of the request and the three words of arguments follow it. The answer is a
; flag and two words. The words are the calling convention of the chain: an
; address is padded on the left, an amount is big endian, which is what the
; calldata holds. The macro leaves the answer in the buffer, and the contract
; reads it.
macro BCOS_CALL_DEX request, answer {
    mov ax,0D00h
    mov si,request
    mov di,answer
    int 60h
}

; Hands the answer of the call back to the chain. The buffer holds the
; words of the answer, the length is in CX.
macro BCOS_RETURN_DATA buffer, length {
    mov ax,0200h
    mov dx,buffer
    mov cx,length
    int 60h
}

; Leaves the program.
macro BCOS_REVERT {
    hlt
}

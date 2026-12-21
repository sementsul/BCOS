; BCOS contract template.
;
; Copy this file, name it after the contract, and fill in the handler of the
; function selector. The checks that every contract needs are already here:
; the length of the calldata, the value that comes with the call and the
; four byte selector of the function.
;
; Every check leaves the program right where it stands, so that the contract
; needs no jump over a distance. A plain 8086 has no near conditional jump:
; the two byte opcode 0F is POP CS on that processor, and the assembler
; would otherwise reach for a jump the machine does not have.

include 'bcos.inc'

format binary as "COM"
use16
org 100h

start:
        BCOS_READ_CTX
        BCOS_CHECK_VALUE

        ; the calldata of a call is the selector followed by its arguments.
        ; The syscall copies the whole calldata, so the buffer has to be big
        ; enough for the longest call the contract accepts.
        BCOS_READ_CALLDATA call_data, 64
        BCOS_CHECK_LENGTH ax, 24

        ; the calldata keeps the selector in network order, so the words
        ; come out the other way round
        mov ax, word [ds:call_data]
        cmp ax,0x40F3                   ; the low word of deposit(address)
        je @selector_ok
        BCOS_REVERT
        @selector_ok:
        mov ax, word [ds:call_data+2]
        cmp ax,0x01FA                   ; the high word of deposit(address)
        je @selector_ok2
        BCOS_REVERT
        @selector_ok2:

        ; the recipient follows the selector
        mov si,call_data+4
        mov di,event_data
        mov cx,20
        rep movsb

        ; the value of the call follows the recipient in the event data
        mov si,CTX_VALUE
        mov di,event_data+20
        mov cx,32
        rep movsb

        ; the topic is the hash of the signature of the event, written as
        ; words the way the processor stores them
        mov word [ds:topic_buffer+1],0xffe1
        mov word [ds:topic_buffer+3],0xc4fc
        mov word [ds:topic_buffer+5],0x3d92
        mov word [ds:topic_buffer+7],0xb504
        mov word [ds:topic_buffer+9],0xf459
        mov word [ds:topic_buffer+11],0x9ad2
        mov word [ds:topic_buffer+13],0xfc8b
        mov word [ds:topic_buffer+15],0xda6c
        mov word [ds:topic_buffer+17],0xeb04
        mov word [ds:topic_buffer+19],0x0d5b
        mov word [ds:topic_buffer+21],0x463c
        mov word [ds:topic_buffer+23],0x5107
        mov word [ds:topic_buffer+25],0x40c2
        mov word [ds:topic_buffer+27],0x5c2c
        mov word [ds:topic_buffer+29],0xc95c
        mov word [ds:topic_buffer+31],0x9c10
        mov byte [ds:topic_buffer],1

        BCOS_EMIT_LOG topic_buffer, event_data, 52

        BCOS_REVERT

; The buffers of the contract follow the code, where the assembler and the
; processor count the same way. The assembler lays them out, so they cannot
; overlap each other, the context or the code.
call_data       rb 64
event_data      rb 64
topic_buffer    rb 36

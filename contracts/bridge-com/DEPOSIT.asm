; BCOS deposit contract.
;
; The contract locks a deposit on the logical chain. The value that comes
; with the call stays in the contract, and the contract announces the
; deposit with an event, so that a relayer can find it without reading the
; whole state.
;
; The call carries the recipient of the bridged value in the calldata:
;
;   calldata: the selector of the function followed by the recipient
;
; The event has one topic and carries the recipient and the value:
;
;   topic0: keccak256("Deposit(address,uint256)")
;   data:   recipient (20 bytes) followed by the value (32 bytes)

include 'bcos.inc'

format binary as "COM"
use16
org 100h

start:
        BCOS_READ_CTX
        BCOS_CHECK_VALUE

        ; the calldata of a call is the selector followed by its arguments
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

        ; the topic is the hash of the signature of the event. The words are
        ; written the way the processor stores them, the little endian way,
        ; because a plain 8086 has no double word form of the instruction.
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

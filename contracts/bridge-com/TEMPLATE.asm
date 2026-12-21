; BCOS contract template.
;
; Copy this file, name it after the contract, and fill in the handler of the
; function selector. The checks that every contract needs are already here:
; the length of the calldata, the value that comes with the call and the
; four byte selector of the function.
;
; The failure exit sits at the top of the program, so that every jump of the
; contract is a short jump. A plain 8086 has no near conditional jump, so a
; contract that grows past the reach of a short jump has to be restructured
; rather than assembled into something the processor cannot run.

include 'bcos.inc'

format binary as "COM"
use16
org 100h

start:
        jmp body                    ; the failure exit sits right here

bcos_fail:
        BCOS_REVERT

body:
        ; the calldata of a call is the selector followed by its arguments.
        ; The syscall copies the whole calldata, so the buffer has to be big
        ; enough for the longest call the contract accepts.
        BCOS_READ_CALLDATA call_data, 64
        BCOS_CHECK_LENGTH ax, 24

        mov ax, word [ds:call_data]       ; the selector of the function
        cmp ax,0xFA01                   ; the low word of deposit(address)
        jne bcos_fail
        mov ax, word [ds:call_data+2]
        cmp ax,0xF340                   ; the high word of deposit(address)
        jne bcos_fail

        BCOS_CHECK_VALUE

        ; the recipient follows the selector
        mov si,call_data+4
        mov di,event_data
        mov cx,20
        rep movsb

        ; the topic is the hash of the signature of the event
        BCOS_HASH signature_string, 23, topic_buffer+1
        mov byte [ds:topic_buffer],1

        ; the value of the call follows the recipient in the event data
        mov si,CTX_VALUE
        mov di,event_data+20
        mov cx,32
        rep movsb

        BCOS_EMIT_LOG topic_buffer, event_data, 52

        BCOS_REVERT

; The buffers are declared at the end of the file. The assembler lays them
; out, so they cannot overlap each other, the context or the code.
; The org places them at 0400h, well past the context that ends at 02FCh.
        org 0300h

call_data       rb 64
event_data      rb 64
topic_buffer    rb 36
signature_string rb 23
        db 'Deposit(address,uint256)',0

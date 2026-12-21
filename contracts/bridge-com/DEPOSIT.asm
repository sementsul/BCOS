; BCOS deposit contract.
;
; The contract locks a deposit on the logical chain. The value that comes
; with the call stays in the contract, and the contract announces the
; deposit with an event, so that a relayer can find it without reading the
; whole state.
;
; The call carries the recipient of the bridged value in the calldata:
;
;   calldata: 20 bytes, the address that receives the value on the other chain
;
; The event has one topic and carries the recipient and the value:
;
;   topic0: keccak256("Deposit(address,uint256)")
;   data:   recipient (20 bytes) followed by the value (32 bytes)
;
; Memory map, all relative to the program segment prefix:
;
;   0200h  topics: count byte and the topic
;   0230h  event data: recipient and value
;   0270h  calldata
;   0290h  execution context
;   0310h  scratch: a copy of the value
;
; The scratch area lies outside the context, which ends at 02FCh.
;
;   context + 00h  sender
;   context + 28h  value
;   context + 48h  block number

format binary as "COM"
use16
org 100h

TOPIC          equ 0200h
DATA           equ 0230h
RECIPIENT      equ 0270h
CONTEXT        equ 0290h
AMOUNT         equ CONTEXT + 28h
SCRATCH        equ 0310h

start:
        mov ax,0500h               ; execution context
        mov di,CONTEXT
        int 60h
        jc done

        mov ax,0100h               ; calldata into the recipient buffer
        mov dx,RECIPIENT
        mov cx,20
        int 60h
        jc done
        cmp ax,20                  ; the recipient has to be there
        jne done

        mov si,AMOUNT              ; a copy of the value
        mov di,SCRATCH
        mov cx,32
        rep movsb
        mov ax,[ds:SCRATCH]        ; a deposit without value locks nothing
        or ax,[ds:SCRATCH+2]
        jz done

        mov si,RECIPIENT           ; the event data: recipient then value
        mov di,DATA
        mov cx,20
        rep movsb
        mov si,SCRATCH
        mov di,DATA+20
        mov cx,32
        rep movsb

        mov byte [ds:TOPIC],1      ; one topic
        mov dword [ds:TOPIC+1],0xedb91c7c
        mov dword [ds:TOPIC+5],0xfba21699
        mov dword [ds:TOPIC+9],0x815cdfbc
        mov dword [ds:TOPIC+13],0xeeeff580
        mov dword [ds:TOPIC+17],0x63764ec5
        mov dword [ds:TOPIC+21],0x30eb7dfb
        mov dword [ds:TOPIC+25],0x48aa0604
        mov dword [ds:TOPIC+29],0x43ac0169

        mov ax,0A00h               ; the event
        mov si,TOPIC
        mov dx,DATA
        mov cx,52
        int 60h

done:
        hlt

; BCOS router contract.
;
; The contract is the door to the other direction of the swap of the pair:
; the token goes in and the native asset comes out. A bot that finds the
; pool above the external price sends the token through it and takes the
; native asset out. The first contract of the pool only knew the native
; asset for the token, so the pair could not express that side.
;
;   swapExactUsdtForBnb(uint256)   sells the token for the native asset
;
; The accounting of the exchange lives in the node; the contract keeps no
; balances. It replaces the first byte of the calldata with the operation
; and asks the exchange through INT 60h AH=0Dh, the same way the pool does.
;
; The caller is the account that owns the token: the exchange takes it from
; the caller and sends the native asset to the caller, so the call carries
; no value of its own.

include '../bridge-com/bcos.inc'

format binary as "COM"
use16
org 100h

CALLDATA   equ 0400h      ; the calldata and the request of the exchange
ANSWER     equ 0500h      ; the answer of the exchange, 65 bytes

start:
        jmp body

body:
        mov ax,0
        mov cx,49
        mov di,CALLDATA
        rep stosw

        BCOS_READ_CALLDATA CALLDATA, 68

        ; the selector of the function is the first four bytes of the
        ; calldata; the words come out the little endian way
        mov ax, word [ds:CALLDATA]
        mov dx, word [ds:CALLDATA+2]

        ; swapExactUsdtForBnb(uint256)
        cmp ax,0xCB56
        jne bcos_fail
        cmp dx,0xDA55
        jne bcos_fail
        mov byte [ds:CALLDATA],15
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_swap
        ; the answer carries the amount of the native asset
        BCOS_RETURN_DATA ANSWER+1, 32
        BCOS_REVERT
dex_failed_swap:
        BCOS_REVERT

bcos_fail:
        BCOS_REVERT

; BCOS pool contract.
;
; The contract is the door to the pool of the logical chain: it keeps no
; balances itself, it asks the accounting of the exchange through the system
; call 0Dh and reports the answer.
;
;   initialize(address,address)    names the two assets of the pair
;   addLiquidity(uint256,uint256)  adds the native asset and the token
;   swapExactBnbForUsdt(uint256)   swaps the native asset for the token
;   getReserves()                  the reserves of the pair
;   removeLiquidity(uint256)       takes the share of a provider back
;
; The account that owns the funds is the caller of the contract: the
; exchange takes the native asset and the token from that account, so the
; call carries no value of its own.

include '../bridge-com/bcos.inc'

format binary as "COM"
use16
org 100h

; The scratch space of the contract. The code of the pool is longer than
; the room between the program and the system area, so the buffers lie
; above both of them and never touch them.
CALLDATA   equ 0400h      ; the calldata and the request of the exchange
ANSWER     equ 0500h      ; the answer of the exchange, 65 bytes

start:
        jmp body

body:
        ; the buffer of the call is clean, so that a word that the call
        ; does not carry never holds an old value
        mov ax,0
        mov cx,49
        mov di,CALLDATA
        rep stosw

        BCOS_READ_CALLDATA CALLDATA, 68

        ; the selector of the function is the first four bytes of the
        ; calldata; the words come out the little endian way
        mov ax, word [ds:CALLDATA]
        mov dx, word [ds:CALLDATA+2]

        ; initialize(address,address)
        cmp ax,0x5C48
        jne not_initialize
        cmp dx,0x55C9
        jne not_initialize
        mov byte [ds:CALLDATA],1
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_initialize
        BCOS_REVERT
dex_failed_initialize:
        BCOS_REVERT
not_initialize:

        ; addLiquidity(uint256,uint256)
        cmp ax,0xD49C
        jne not_add
        cmp dx,0xDA41
        jne not_add
        mov byte [ds:CALLDATA],6
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_add
        BCOS_REVERT
dex_failed_add:
        BCOS_REVERT
not_add:

        ; swapExactBnbForUsdt(uint256)
        cmp ax,0x5CAD
        jne not_swap
        cmp dx,0x3DC2
        jne not_swap
        mov byte [ds:CALLDATA],7
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_swap
        BCOS_REVERT
dex_failed_swap:
        BCOS_REVERT
not_swap:

        ; getReserves()
        cmp ax,0x0209
        jne not_reserves
        cmp dx,0xACF1
        jne not_reserves
        mov byte [ds:CALLDATA],5
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_reserves
        ; the two words of the answer are the two reserves
        BCOS_RETURN_DATA ANSWER+1, 64
        BCOS_REVERT
dex_failed_reserves:
        BCOS_REVERT
not_reserves:

        ; token0()
        cmp ax,0xFE0D
        jne not_token0
        cmp dx,0x8116
        jne not_token0
        mov byte [ds:CALLDATA],13
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_token0
        ; the answer holds the two assets of the pair
        BCOS_RETURN_DATA ANSWER+1, 32
        BCOS_REVERT
dex_failed_token0:
        BCOS_REVERT
not_token0:

        ; token1()
        cmp ax,0x12D2
        jne not_token1
        cmp dx,0xA720
        jne not_token1
        mov byte [ds:CALLDATA],13
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_token1
        ; the second word of the answer is the second asset
        BCOS_RETURN_DATA ANSWER+33, 32
        BCOS_REVERT
dex_failed_token1:
        BCOS_REVERT
not_token1:

        ; slot0()
        cmp ax,0x5038
        jne not_slot0
        cmp dx,0xBDC7
        jne not_slot0
        mov byte [ds:CALLDATA],14
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_slot0
        BCOS_RETURN_DATA ANSWER+1, 32
        BCOS_REVERT
dex_failed_slot0:
        BCOS_REVERT
not_slot0:

        ; removeLiquidity(uint256)
        cmp ax,0x8F9C
        jne bcos_fail
        cmp dx,0x239F
        jne bcos_fail
        mov byte [ds:CALLDATA],11
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_remove
        BCOS_REVERT
dex_failed_remove:
        BCOS_REVERT

bcos_fail:
        BCOS_REVERT

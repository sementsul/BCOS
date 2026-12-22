; BCOS USDT contract.
;
; The contract is the token of the logical chain. It keeps no balances
; itself, it asks the accounting of the exchange through the system call
; 0Dh and reports the answer.
;
;   mint(address,uint256)        mints the token to an account
;   balanceOf(address)           the balance of an account
;   totalSupply()               the supply of the token
;   decimals()                  the number of the decimals
;   transfer(address,uint256)   moves the token to an account
;   approve(address,uint256)    lets another account spend the token
;   allowance(address,address)  what another account may spend
;
; The account that owns the tokens is the caller of the contract: the
; exchange moves the tokens of that account.

include '../bridge-com/bcos.inc'

format binary as "COM"
use16
org 100h

; The scratch space of the contract. The code of the token is longer than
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

        ; mint(address,uint256)
        cmp ax,0xC140
        jne not_mint
        cmp dx,0x190F
        jne not_mint
        mov byte [ds:CALLDATA],2
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_mint
        BCOS_REVERT
dex_failed_mint:
        BCOS_REVERT
not_mint:

        ; balanceOf(address)
        cmp ax,0xA070
        jne not_balance
        cmp dx,0x3182
        jne not_balance
        mov byte [ds:CALLDATA],3
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_balance
        ; the first word of the answer is the balance
        BCOS_RETURN_DATA ANSWER+1, 32
        BCOS_REVERT
dex_failed_balance:
        BCOS_REVERT
not_balance:

        ; totalSupply()
        cmp ax,0x1618
        jne not_supply
        cmp dx,0xDD0D
        jne not_supply
        mov byte [ds:CALLDATA],4
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_supply
        BCOS_RETURN_DATA ANSWER+1, 32
        BCOS_REVERT
dex_failed_supply:
        BCOS_REVERT
not_supply:

        ; decimals()
        cmp ax,0x3C31
        jne not_decimals
        cmp dx,0x67E5
        jne not_decimals
        mov byte [ds:CALLDATA],12
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_decimals
        BCOS_RETURN_DATA ANSWER+1, 32
        BCOS_REVERT
dex_failed_decimals:
        BCOS_REVERT
not_decimals:

        ; transfer(address,uint256)
        cmp ax,0x05A9
        jne not_transfer
        cmp dx,0xBB9C
        jne not_transfer
        mov byte [ds:CALLDATA],8
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_transfer
        BCOS_RETURN_DATA ANSWER+1, 32
        BCOS_REVERT
dex_failed_transfer:
        BCOS_REVERT
not_transfer:

        ; approve(address,uint256)
        cmp ax,0x5E09
        jne not_approve
        cmp dx,0xB3A7
        jne not_approve
        mov byte [ds:CALLDATA],9
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_approve
        BCOS_RETURN_DATA ANSWER+1, 32
        BCOS_REVERT
dex_failed_approve:
        BCOS_REVERT
not_approve:

        ; allowance(address,address)
        cmp ax,0x62DD
        jne not_allowance
        cmp dx,0x3EED
        jne not_allowance
        mov byte [ds:CALLDATA],10
        BCOS_CALL_DEX CALLDATA, ANSWER
        jc dex_failed_allowance
        BCOS_RETURN_DATA ANSWER+1, 32
        BCOS_REVERT
dex_failed_allowance:
        BCOS_REVERT
not_allowance:

        ; an unknown call reaches no exchange and leaves the chain alone
        BCOS_REVERT

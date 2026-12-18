format binary as "COM"
use16
org 100h

start:
        mov ah,01h
        mov dx,calldata
        mov cx,260
        int 60h
        cmp ax,4
        jb fail

        cmp byte [calldata],31h
        jne check_total
        cmp byte [calldata+1],3ch
        jne check_total
        cmp byte [calldata+2],0e5h
        jne check_total
        cmp byte [calldata+3],67h
        je decimals

check_total:
        cmp byte [calldata],18h
        jne check_balance
        cmp byte [calldata+1],16h
        jne check_balance
        cmp byte [calldata+2],0dh
        jne check_balance
        cmp byte [calldata+3],0ddh
        je total_supply

check_balance:
        cmp byte [calldata],70h
        jne fail
        cmp byte [calldata+1],0a0h
        jne fail
        cmp byte [calldata+2],82h
        jne fail
        cmp byte [calldata+3],31h
        je balance_of

fail:
        mov ax,1
        stc
        hlt

decimals:
        mov cx,32
        mov al,0
        mov di,decimals_data
clear_decimals:
        mov byte [di],al
        inc di
        dec cx
        jnz clear_decimals
        mov byte [decimals_data+31],18
        mov ah,02h
        mov dx,decimals_data
        mov cx,32
        int 60h
        hlt

total_supply:
        mov ah,02h
        mov dx,zero_word
        mov cx,32
        int 60h
        hlt

balance_of:
        mov ah,02h
        mov dx,zero_word
        mov cx,32
        int 60h
        hlt

calldata     rb 260
decimals_data rb 32
zero_word    rb 32

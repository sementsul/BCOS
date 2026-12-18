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

        cmp byte [calldata],48h
        jne check_reserves
        cmp byte [calldata+1],5ch
        jne check_reserves
        cmp byte [calldata+2],0c9h
        jne check_reserves
        cmp byte [calldata+3],55h
        je initialize

check_reserves:
        cmp byte [calldata],09h
        jne check_swap
        cmp byte [calldata+1],02h
        jne check_swap
        cmp byte [calldata+2],0f1h
        jne check_swap
        cmp byte [calldata+3],0ach
        je get_reserves

check_swap:
        cmp byte [calldata],6dh
        jne fail
        cmp byte [calldata+1],9ah
        jne fail
        cmp byte [calldata+2],64h
        jne fail
        cmp byte [calldata+3],0ah
        je swap

fail:
        mov ax,1
        stc
        hlt

initialize:
        ; Calldata ABI layout: bytes 4..23 token0, bytes 24..43 token1.
        mov cx,32
        mov di,slot_token0
        xor ax,ax
initialize_slot0_clear:
        mov byte [di],al
        inc di
        dec cx
        jnz initialize_slot0_clear
        mov cx,32
        mov di,slot_token1
        xor ax,ax
initialize_slot1_clear:
        mov byte [di],al
        inc di
        dec cx
        jnz initialize_slot1_clear
        mov byte [slot_token1+31],1
        mov si,calldata
        add si,28
        mov di,token0_key
        mov cx,32
        xor ax,ax
initialize_key0:
        mov byte [di],al
        inc di
        dec cx
        jnz initialize_key0
        mov di,token0_key
        mov cx,20
        add di,12
copy_token0:
        mov al,[si]
        mov [di],al
        inc si
        inc di
        dec cx
        jnz copy_token0

        mov si,calldata
        add si,48
        mov di,token1_key
        mov cx,32
        xor ax,ax
initialize_key1_fill:
        mov byte [di],al
        inc di
        dec cx
        jnz initialize_key1_fill
        mov si,calldata
        add si,48
        mov di,token1_key
        add di,12
        mov cx,20
copy_token1:
        mov al,[si]
        mov [di],al
        inc si
        inc di
        dec cx
        jnz copy_token1

        mov ah,04h
        mov si,slot_token0
        mov dx,token0_key
        int 60h
        mov ah,04h
        mov si,slot_token1
        mov dx,token1_key
        int 60h
        mov ah,02h
        mov dx,zero_word
        mov cx,32
        int 60h
        hlt

get_reserves:
        mov ah,03h
        mov si,slot_reserve0
        mov di,reserve0
        push ds
        pop es
        int 60h
        mov ah,03h
        mov si,slot_reserve1
        mov di,reserve1
        push ds
        pop es
        int 60h
        mov ah,02h
        mov dx,reserve0
        mov cx,64
        int 60h
        hlt

swap:
        ; Generic pool: read token0/token1, then cross-call at AH=09h.
        mov ah,03h
        mov si,slot_token0
        mov di,token0_key
        push ds
        pop es
        int 60h
        mov ah,03h
        mov si,slot_token1
        mov di,token1_key
        push ds
        pop es
        int 60h
        mov ax,1
        stc
        hlt

calldata    rb 260
slot_token0 rb 32
slot_token1 rb 32
slot_reserve0 rb 32
slot_reserve1 rb 32
token0_key  rb 32
token1_key  rb 32
reserve0    rb 32
reserve1    rb 32
zero_word   rb 32

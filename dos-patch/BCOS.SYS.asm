format binary as "SYS"
use16

device_header:
        dw -1
        dw -1
        dw 0x8000
        dw strategy
        dw interrupt
        db "BCOS$   "

request_segment dw 0
request_offset dw 0

strategy:
        mov [cs:request_segment],es
        mov [cs:request_offset],bx
        retf

interrupt:
        push ds
        push ax
        mov ax,[cs:request_segment]
        mov ds,ax
        mov bx,[cs:request_offset]
        cmp word [bx+2],0
        jne not_init
        mov word [bx+3],0x0100
        mov word [bx+0eh],driver_end
        mov word [bx+10h],cs
        jmp interrupt_done
not_init:
        mov word [bx+3],0x810C
interrupt_done:
        pop ax
        pop ds
        retf

driver_end:

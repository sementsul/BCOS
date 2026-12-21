format binary as "COM"
use16
org 100h
start:
        mov byte [ds:0200h],1
        mov ax,0A00h
        mov si,0200h
        mov dx,0230h
        mov cx,52
        int 60h
        hlt

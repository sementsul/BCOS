format binary as "COM"
use16
org 100h
start:
        mov ax,0100h
        mov dx,0270h
        mov cx,20
        int 60h
        hlt

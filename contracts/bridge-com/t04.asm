format binary as "COM"
use16
org 100h
start:
        mov ax,0400h
        mov si,0200h
        mov dx,0240h
        int 60h
        hlt

format binary as "COM"
use16
org 100h
start:
        mov si,0270h
        mov di,02C0h
        mov cx,32
        rep movsb
        hlt

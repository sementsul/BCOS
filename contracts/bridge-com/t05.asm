format binary as "COM"
use16
org 100h
start:
        mov ax,0500h
        mov di,0290h
        int 60h
        hlt

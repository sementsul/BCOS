format binary as "COM"
use16
org 100h

start:
        mov ax,0400h       ; write storage
        mov si,0200h       ; DS:SI = storage key
        mov dx,0240h       ; DS:DX = value
        int 60h
        jc done
        mov ax,0300h       ; read storage
        mov si,0200h       ; DS:SI = storage key
        mov di,0280h       ; ES:DI = out buffer
        int 60h
done:
        hlt

; BCOS Multicall3 contract.
;
; The contract is the door of the aggregator of the chain. It takes the
; standard aggregate3 of Multicall3 and calls every target through the
; system call 09h, the cross-contract call of the chain. The bytes of an
; inner call lie in the calldata of the outer call, so the contract never
; copies them: it points the chain at them.
;
;   aggregate3((address,bool,bytes)[])  the calls of a bot
;
; The answer is the standard one: an array of the results, and every result
; carries the flag of the call and the bytes it returned.
;
; A call that fails leaves its flag: the contract sets success = false and
; goes on with the next call, unless the flag of the failure says that the
; call must fail as a whole. The bytes of a failed call are empty, as the
; canonical aggregator returns them.
;
; The calldata of the call:
;
;   +00h  the selector, four bytes
;   +04h  the offset of the array, the word 20h
;   +24h  the number of the calls
;   +44h  the head of the offsets of the calls, one word per call
;   the calls themselves: the address, the flag of the failure, the offset
;   of the call data, the length of the call data and the call data
;
; The answer of the call:
;
;   +00h  the offset of the array, the word 20h
;   +20h  the number of the calls
;   +40h  the head of the offsets of the results, one word per call
;   the results themselves: the flag of the call, the offset of the bytes,
;   the length of the bytes and the bytes
;
; The words of the ABI are big endian, and the words of the processor are
; little endian: the contract exchanges the bytes of every word it reads
; and of every word it writes. The processor of the contract is a plain
; 8086: it knows no near conditional jump, so every branch of the
; contract is a short one, and every absolute address of the contract is
; reached through the register of the displacement, because the assembler
; keeps the zero base pointer of the program for them.

include '../bridge-com/bcos.inc'

format binary as "COM"
use16
org 100h

; The scratch space of the contract. The code of the contract is longer
; than the room between the program and the system area, so the buffers
; lie above both of them and never touch them.
CALLDATA   equ 0400h      ; the calldata of the call, 8192 bytes
SCRATCH    equ 2400h      ; the records of the calls, 24 records of 1056 bytes
ANSWER     equ 8800h      ; the answer of the call, 28672 bytes
ZERO32     equ 0F800h     ; the value of the calls, 32 zero bytes

RECORD     equ 1056       ; the head of a record and the answer of a call
MAXCALLS   equ 24         ; the number of the calls of one batch
MAXRETURN  equ 1024       ; the length of the answer of one call

start:
        jmp body

body:
        ; the value of the calls is zero: the contract carries no value
        ; of its own
        mov ax,0
        mov cx,4
        mov di,ZERO32
        rep stosw

        BCOS_READ_CALLDATA CALLDATA, 8192

        ; the selector of the function is the first four bytes of the
        ; calldata; the words come out the little endian way
        mov ax, word [ds:CALLDATA]
        mov dx, word [ds:CALLDATA+2]

        ; aggregate3((address,bool,bytes)[])
        cmp ax,0xAD82
        je selector_first
        jmp bcos_fail
selector_first:
        cmp dx,0xCB56
        je selector_ok
        jmp bcos_fail
selector_ok:
        ; the number of the calls is the length of the array; it ends up
        ; in the two last bytes of the word, and the words of the ABI are
        ; big endian
        mov cx, word [ds:CALLDATA+66]
        xchg cl,ch
        cmp cx,MAXCALLS
        jbe calls_fit
        jmp bcos_fail
calls_fit:
        ; the head of the answer: the offset of the array and its length
        mov word [ds:ANSWER+30],0x2000
        mov dx,cx
        xchg dl,dh
        mov word [ds:ANSWER+62],dx

        ; the loop over the calls: the pointer to the head of the offsets
        ; of the calls and the pointer to the answer of the call
        mov si,CALLDATA+68
        mov di,SCRATCH+32
        mov ax,cx

next_call:
        push si                      ; the head of the offsets of the calls
        ; the offset of the call in the array: the two last bytes of the
        ; word of the head
        mov dx, word [ds:si+30]
        xchg dl,dh
        mov bx,CALLDATA+68
        add bx,dx                    ; bx = the tuple of the call
        ; the target: the address of the tuple, twenty bytes at the end
        ; of its first word
        mov si,bx
        add si,12                    ; si = the target
        ; the call data: the offset at the third word of the tuple, the
        ; length at the word of the data, the data itself after it
        mov dx, word [ds:bx+94]
        xchg dl,dh
        add bx,dx                    ; bx = the word of the length
        mov cx, word [ds:bx+30]
        xchg cl,ch                   ; cx = the length of the call data
        add bx,32                    ; bx = the call data itself
        ; the call: the state of the loop lies on the stack
        push bx                      ; the call data
        push di                      ; the answer of the call
        push ax                      ; the number of the calls left
        mov ax,0900h
        mov dx,ZERO32
        mov bp,MAXRETURN
        int 60h
        mov bp,0                     ; the addresses of the contract need it
        jnc call_ok
        ; the call failed: the flag of the failure decides
        pop ax
        pop di
        pop bx
        pop si
        mov dx, word [ds:si+30]
        xchg dl,dh
        mov bx,CALLDATA+68
        add bx,dx                    ; bx = the tuple of the call
        cmp byte [ds:bx+63],0
        jne call_failed
        jmp bcos_fail
call_failed:
        mov byte [ds:di-32],0
        mov word [ds:di-30],0
        jmp call_done
call_ok:
        pop ax
        pop di
        pop bx
        pop si
        mov byte [ds:di-32],1
        mov word [ds:di-30],cx
call_done:
        ; the next call: the next word of the head and the next record
        add si,32
        add di,RECORD
        dec ax
        jnz next_call

        ; the answer: the head of the offsets of the results and the
        ; results themselves
        mov cx, word [ds:CALLDATA+66]
        xchg cl,ch
        mov bx,cx
        add bx,bx                    ; the offset of the first result: the
        add bx,bx                    ; head of the offsets is five words
        add bx,bx
        add bx,bx
        add bx,bx
        mov si,ANSWER+64
        mov bp,ANSWER+64
        add bp,bx                    ; bp = the result of the first call
        mov di,SCRATCH+32
        mov ax,cx

next_result:
        push si
        push di
        push ax
        ; the offset of the result
        mov dx,bx
        xchg dl,dh
        mov word [ds:si+30],dx
        ; the flag of the call
        mov dh, byte [ds:di-32]
        mov byte [ds:bp+31],dh
        ; the offset of the bytes of the answer inside the result
        mov word [ds:bp+62],0x4000
        ; the length of the answer of the call
        mov cx, word [ds:di-30]
        mov dx,cx
        xchg dl,dh
        mov word [ds:bp+94],dx
        ; the answer of the call: the bytes of the record, and the empty
        ; bytes that follow them
        add cx,31
        and cx,0FFE0h
        mov si,di
        mov di,bp
        add di,96
        rep movsb
        pop ax
        pop di
        pop si
        ; the next result: it grows by the answer of the call
        mov cx, word [ds:di-30]
        add cx,31
        and cx,0FFE0h
        add bp,96
        add bp,cx                    ; the result of the next call
        add bx,96
        add bx,cx                    ; the offset of the next result
        add si,32
        add di,RECORD
        dec ax
        jnz next_result

        ; the length of the answer: the head of the array, the head of the
        ; offsets and the results
        add bx,64
        BCOS_RETURN_DATA ANSWER, bx

bcos_fail:
        BCOS_REVERT

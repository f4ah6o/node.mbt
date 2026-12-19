.section .rodata
.global nm_bootstrap
.global nm_bootstrap_end
nm_bootstrap:
.incbin "build/bootstrap.js"
nm_bootstrap_end:
.byte 0
.global nm_amaro
.global nm_amaro_end
nm_amaro:
.incbin "build/amaro/wasm.js"
nm_amaro_end:
.byte 0
.incbin "build/amaro/LICENSE.md"
.byte 0
.incbin "build/amaro/LICENSE"
.byte 0
.section .note.GNU-stack,"",@progbits

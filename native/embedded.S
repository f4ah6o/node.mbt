.section .rodata
.global nm_bootstrap
.global nm_bootstrap_end
nm_bootstrap:
.incbin "build/bootstrap.js"
nm_bootstrap_end:
.byte 0
.section .note.GNU-stack,"",@progbits

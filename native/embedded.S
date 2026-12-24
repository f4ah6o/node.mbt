#ifndef NM_BOOTSTRAP_BYTECODE
#define NM_BOOTSTRAP_BYTECODE 1
#endif
#ifndef NM_COMPRESS_ASSETS
#define NM_COMPRESS_ASSETS 1
#endif
#ifndef NM_FEAT_AMARO
#define NM_FEAT_AMARO 1
#endif

.section .rodata
.global nm_bootstrap
.global nm_bootstrap_end
nm_bootstrap:
#if NM_BOOTSTRAP_BYTECODE && NM_COMPRESS_ASSETS
.incbin "build/bootstrap.bc.z"
#elif NM_BOOTSTRAP_BYTECODE
.incbin "build/bootstrap.bc"
#elif NM_COMPRESS_ASSETS
.incbin "build/bootstrap.js.z"
#else
.incbin "build/bootstrap.js"
#endif
nm_bootstrap_end:
.byte 0

#if NM_FEAT_AMARO
.global nm_amaro
.global nm_amaro_end
nm_amaro:
#if NM_COMPRESS_ASSETS
.incbin "build/amaro/wasm.js.z"
#else
.incbin "build/amaro/wasm.js"
#endif
nm_amaro_end:
.byte 0
.incbin "build/amaro/LICENSE.md"
.byte 0
.incbin "build/amaro/LICENSE"
.byte 0
#endif

.section .note.GNU-stack,"",@progbits

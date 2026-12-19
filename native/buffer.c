// SharedArrayBuffer wrappers can outlive one another. The QuickJS shared
// memory callbacks keep one reference per wrapper, independent of JS GC.
#include "host.h"

#include <stddef.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>

typedef struct {
    atomic_size_t references;
    _Alignas(max_align_t) unsigned char bytes[];
} SharedBytes;

static SharedBytes *owner(void *bytes) {
    return (SharedBytes *)((unsigned char *)bytes - offsetof(SharedBytes, bytes));
}

static void *shared_allocate(void *opaque, size_t size) {
    if (size > SIZE_MAX - sizeof(SharedBytes)) return NULL;
    SharedBytes *store = malloc(sizeof(*store) + size);
    if (!store) return NULL;
    atomic_init(&store->references, 1);
    return store->bytes;
}

static void shared_retain(void *opaque, void *bytes) {
    atomic_fetch_add_explicit(&owner(bytes)->references, 1, memory_order_relaxed);
}

static void shared_release(void *opaque, void *bytes) {
    SharedBytes *store = owner(bytes);
    if (atomic_fetch_sub_explicit(&store->references, 1, memory_order_acq_rel) == 1)
        free(store);
}

static JSValue clone_shared(JSContext *ctx, JSValueConst self, int argc,
                            JSValueConst *argv, int shared_class) {
    // JS_GetArrayBuffer accepts ordinary detachable buffers too. Only a
    // genuine SharedArrayBuffer has storage allocated by shared_allocate.
    if (argc < 1 || JS_GetClassID(argv[0]) != (JSClassID)shared_class)
        return JS_ThrowTypeError(ctx, "Expected SharedArrayBuffer");
    size_t length;
    uint8_t *data = JS_GetArrayBuffer(ctx, &length, argv[0]);
    if (!data) return JS_EXCEPTION;
    return JS_NewArrayBuffer(ctx, data, length, NULL, NULL, 1);
}

int nm_install_buffer(JSContext *ctx, JSValueConst host) {
    // Install before guest code or any shared allocation in this runtime.
    const JSSharedArrayBufferFunctions functions = {
        .sab_alloc = shared_allocate,
        .sab_free = shared_release,
        .sab_dup = shared_retain,
    };
    JS_SetSharedArrayBufferFunctions(JS_GetRuntime(ctx), &functions);
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue ctor = JS_GetPropertyStr(ctx, global, "SharedArrayBuffer");
    JS_FreeValue(ctx, global);
    if (JS_IsException(ctor)) return -1;
    JSValue zero = JS_NewInt32(ctx, 0);
    JSValue sample = JS_CallConstructor(ctx, ctor, 1, &zero);
    JS_FreeValue(ctx, ctor);
    if (JS_IsException(sample)) return -1;
    JSClassID shared_class = JS_GetClassID(sample);
    JS_FreeValue(ctx, sample);
    JSValue fn = JS_NewCFunctionMagic(ctx, clone_shared, "cloneSharedBuffer", 1,
                                      JS_CFUNC_generic_magic, (int)shared_class);
    if (JS_IsException(fn)) return -1;
    return JS_SetPropertyStr(ctx, host, "cloneSharedBuffer", fn) < 0 ? -1 : 0;
}

// A cross-thread packet owns a reference while neither JS context can see it.
void nm_retain_shared(void *bytes) { shared_retain(NULL, bytes); }
void nm_release_shared(void *bytes) { shared_release(NULL, bytes); }
